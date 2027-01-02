import cron from 'node-cron';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { DataPaths } from '../config/data-paths';
import type { SecretBox } from '../integrations/secret-box';
import { log } from '../middleware/logger';
import type { Scheduler } from '../plugins/scheduler/index';
import type { StorageService } from '../storage/service';
import type { BackupTrigger } from './manifest';
import { applyRestore, planRestore, RestoreError, type AttachmentMode, type RestorePlan, type RestoreResult, type RestoreTarget } from './restore';
import {
  appendHistory,
  BackupError,
  createBackup,
  historyFromError,
  historyFromResult,
  listBackups,
  pruneBackups,
  readBackupSettings,
  readHistory,
  resolveBackupName,
  writeBackupSettings,
  type BackupContext,
  type BackupListItem,
  type BackupSettings,
  type HistoryEntry,
} from './service';

// ── 앱 안 백업 관리 (관리자 화면·예약) ─────────────────────────────
//
// - 한 번에 하나만 (백업이든 복원이든). 예약 백업은 Scheduler 작업 'core-backup'.
// - 결과는 데이터 폴더의 backup-history.json에 남긴다 (DB가 꺼져도·복원해도 기록이 남게).
// - 복원은 앱을 잠깐 멈추고(런타임의 maintenance) 바꾼 뒤 다시 시작한다. 멈추기 전에 복원 전 자동 백업을 만든다.

export const BACKUP_TASK = 'core-backup';

export interface MaintenanceRunner {
  /** 앱을 멈추고 fn을 실행한 뒤 다시 시작한다 (fn이 실패해도 다시 시작) */
  runMaintenance<T>(label: string, fn: (connect: () => Promise<DbProvider>) => Promise<T>): Promise<T>;
}

export interface BackupManagerDeps {
  db: DbProvider;
  provider: 'sqlite' | 'postgres';
  paths: DataPaths;
  backupDir: () => string;
  backupDirSource: () => string;
  secretBox: SecretBox;
  storage: StorageService;
  scheduler: Scheduler;
  coreMigrationsDir: string;
  modulesDir: string;
  env: NodeJS.ProcessEnv;
  /** 복원 대상 (지금 환경) */
  restoreTarget: () => RestoreTarget;
  /** 기록을 남긴 뒤 (알림함 — 실패면 관리자 알림). 던져도 백업·복원에는 영향 없음 */
  onHistory?: (entry: HistoryEntry) => void | Promise<void>;
  /** 시험용 */
  onBackupStep?: (step: string) => void | Promise<void>;
  onRestoreStep?: (step: string) => void | Promise<void>;
}

export interface JobState {
  kind: 'backup' | 'restore';
  trigger: string;
  startedAt: string;
  step: string;
  file: string | null;
}

export class BackupBusyError extends Error {
  public constructor(public readonly job: JobState) {
    super(job.kind === 'backup' ? '다른 백업이 진행 중입니다.' : '복원이 진행 중입니다.');
    this.name = 'BackupBusyError';
  }
}

export class BackupManager {
  private job: JobState | null = null;
  private runner: MaintenanceRunner | null = null;

  public constructor(private readonly deps: BackupManagerDeps) {}

  public setMaintenanceRunner(runner: MaintenanceRunner): void {
    this.runner = runner;
  }

  public get running(): JobState | null {
    return this.job ? { ...this.job } : null;
  }

  public get backupDir(): string {
    return this.deps.backupDir();
  }

  // ── 설정·예약 ──────────────────────────────────────────────

  public settings(): BackupSettings {
    return readBackupSettings(this.deps.paths);
  }

  /** 예약을 등록한다 (앱 시작 때·설정을 바꿀 때) */
  public applySchedule(): void {
    const s = this.settings();
    this.deps.scheduler.unregister(BACKUP_TASK);
    if (!s.schedule.enabled) return;
    this.deps.scheduler.register({
      name: BACKUP_TASK,
      cronExpr: s.schedule.cron,
      timezone: s.schedule.timezone,
      handler: async () => {
        const entry = await this.runBackup('scheduled');
        // 실패는 기록·로그·상태 화면으로 알린다. 작업 기록(scheduler_logs)에도 실패로 남기려고 던진다.
        if (entry.status === 'failed') throw new Error(`[${entry.error?.code}] ${entry.error?.message}`);
      },
    });
  }

  public updateSettings(next: BackupSettings): BackupSettings {
    if (!cron.validate(next.schedule.cron)) throw new BackupError('BACKUP_INVALID', `예약 시간(cron) 형식이 올바르지 않습니다: ${next.schedule.cron}`, '예: "30 3 * * *" (매일 03:30)');
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: next.schedule.timezone });
    } catch {
      throw new BackupError('BACKUP_INVALID', `시간대 이름이 올바르지 않습니다: ${next.schedule.timezone}`, '예: Asia/Seoul, UTC');
    }
    if (!Number.isInteger(next.retention.keepLast) || next.retention.keepLast < 1 || next.retention.keepLast > 1000) {
      throw new BackupError('BACKUP_INVALID', '보관 개수는 1~1000입니다.', '');
    }
    if (next.retention.maxAgeDays !== null && (!Number.isInteger(next.retention.maxAgeDays) || next.retention.maxAgeDays < 1 || next.retention.maxAgeDays > 3650)) {
      throw new BackupError('BACKUP_INVALID', '보관 기간은 1~3650일이거나 비워 둡니다.', '');
    }
    writeBackupSettings(this.deps.paths, next);
    this.applySchedule();
    return this.settings();
  }

  /** 다음 예약 시각 (켜져 있을 때) — node-cron이 계산 */
  public nextRun(): string | null {
    const s = this.settings();
    if (!s.schedule.enabled) return null;
    try {
      const task = cron.createTask(s.schedule.cron, () => undefined, { timezone: s.schedule.timezone });
      // getNextRun()은 시작한 작업에서만 값을 준다 — 시간 계산만 하는 getNextRuns를 쓴다
      const next = task.getNextRuns(1)[0] ?? null;
      void task.destroy();
      return next ? next.toISOString() : null;
    } catch {
      return null;
    }
  }

  // ── 목록·기록 ──────────────────────────────────────────────

  public list(): BackupListItem[] {
    return listBackups(this.backupDir);
  }

  public history(): HistoryEntry[] {
    return readHistory(this.deps.paths);
  }

  public lastSuccess(): HistoryEntry | null {
    return this.history().find((h) => h.type === 'backup' && h.status === 'ok') ?? null;
  }

  public lastAttempt(): HistoryEntry | null {
    return this.history().find((h) => h.type === 'backup') ?? null;
  }

  /** 기록 파일에 남기고 알린다 (알림 실패는 무시 — 기록 파일이 기준) */
  private record(entry: HistoryEntry): void {
    appendHistory(this.deps.paths, entry);
    try {
      void Promise.resolve(this.deps.onHistory?.(entry)).catch(() => undefined);
    } catch {
      /* 알림 실패는 백업 결과를 바꾸지 않는다 */
    }
  }

  // ── 백업 ──────────────────────────────────────────────────

  private context(): BackupContext {
    const s = this.settings();
    return {
      db: this.deps.db,
      provider: this.deps.provider,
      paths: this.deps.paths,
      backupDir: this.backupDir,
      secretBox: this.deps.secretBox,
      storage: this.deps.storage,
      coreMigrationsDir: this.deps.coreMigrationsDir,
      modulesDir: this.deps.modulesDir,
      env: this.deps.env,
      includeSecretKey: s.includeSecretKey,
      onStep: async (step) => {
        if (this.job) this.job.step = step;
        await this.deps.onBackupStep?.(step);
      },
    };
  }

  /** 백업 하나 (끝날 때까지 기다림). 실패해도 던지지 않고 실패 기록을 돌려준다 (진행 중이면 BackupBusyError). */
  public async runBackup(trigger: BackupTrigger, by: HistoryEntry['by'] = null): Promise<HistoryEntry> {
    if (this.job) {
      if (trigger === 'scheduled') {
        log.warn('backup', `예약 백업을 건너뜀 — ${this.job.kind === 'backup' ? '다른 백업' : '복원'}이 진행 중`);
      }
      throw new BackupBusyError(this.job);
    }
    const startedAt = new Date().toISOString();
    this.job = { kind: 'backup', trigger, startedAt, step: 'start', file: null };
    try {
      return await this.backupNow(trigger, startedAt, by);
    } finally {
      this.job = null;
    }
  }

  private async backupNow(trigger: BackupTrigger, startedAt: string, by: HistoryEntry['by'] = null): Promise<HistoryEntry> {
    log.info('backup', `백업 시작 (${trigger}) → ${this.backupDir}`);
    try {
      const result = await createBackup(this.context(), trigger);
      // 보관 정리는 성공한 뒤에만 (성공한 백업만 셈)
      const pruned = pruneBackups(this.backupDir, this.settings().retention);
      const entry: HistoryEntry = { ...historyFromResult(result, startedAt, pruned), ...(by ? { by } : {}) };
      this.record(entry);
      log.success('backup', `백업 완료: ${result.sidecar.file} (${result.sidecar.sizeBytes} bytes, 첨부 ${result.sidecar.files}개)${pruned.length ? `, 오래된 백업 ${pruned.length}개 정리` : ''}`);
      return entry;
    } catch (err) {
      const entry: HistoryEntry = { ...historyFromError(err, trigger, startedAt), ...(by ? { by } : {}) };
      this.record(entry);
      log.error('backup', `백업 실패 [${entry.error?.code}] ${entry.error?.message}`);
      if (entry.error?.hint) log.error('backup', `  → ${entry.error.hint}`);
      return entry;
    }
  }

  /** 관리자 "지금 백업": 뒤에서 시작하고 바로 돌아온다 (화면이 진행을 봄) */
  public startBackup(trigger: BackupTrigger, by: HistoryEntry['by'] = null): JobState {
    if (this.job) throw new BackupBusyError(this.job);
    void this.runBackup(trigger, by).catch(() => undefined);
    return this.running!;
  }

  // ── 복원 ──────────────────────────────────────────────────

  public resolve(name: string): string | null {
    return resolveBackupName(this.backupDir, name);
  }

  public async preview(name: string, attachments: AttachmentMode): Promise<RestorePlan> {
    const file = this.resolve(name);
    if (!file) throw new RestoreError('RESTORE_NOT_FOUND', '백업 파일을 찾지 못했습니다.', '목록을 새로 고치세요.');
    if (this.job) throw new BackupBusyError(this.job);
    return planRestore(file, this.deps.restoreTarget(), { attachments, currentDb: this.deps.db });
  }

  /**
   * 복원을 시작한다: 미리보기를 다시 하고(막히면 거절) → 복원 전 자동 백업 → 앱을 멈추고 바꾸기 → 다시 시작.
   * 미리보기 검사와 자동 백업은 앱이 도는 동안, 바꾸기는 maintenance 안에서. 결과는 기록에 남긴다.
   */
  public async startRestore(name: string, attachments: AttachmentMode, by: HistoryEntry['by'] = null): Promise<{ plan: RestorePlan; done: Promise<HistoryEntry> }> {
    if (!this.runner) throw new RestoreError('RESTORE_UNAVAILABLE', '이 서버에서는 화면 복원을 쓸 수 없습니다.', 'CLI(fieldstack restore)를 쓰세요.');
    const plan = await this.preview(name, attachments);
    if (plan.blocked) return { plan, done: Promise.resolve(this.restoreFailed(name, new RestoreError('RESTORE_BLOCKED', '미리보기에서 막힌 항목이 있어 복원하지 않았습니다.', '미리보기의 "막힘" 항목을 해결하세요.'), new Date().toISOString(), null, by)) };
    if (this.job) throw new BackupBusyError(this.job);
    const startedAt = new Date().toISOString();
    this.job = { kind: 'restore', trigger: 'admin-restore', startedAt, step: 'pre-backup', file: name };
    const runner = this.runner;
    const done = (async (): Promise<HistoryEntry> => {
      // 복원이 실패해도 기록에 남게 try 밖에 둔다 (되돌릴 때 쓸 백업이 무엇인지)
      let preBackup: string | null = null;
      try {
        if (plan.needsPreBackup) {
          const pre = await this.backupNow('pre-restore', startedAt, by);
          if (pre.status !== 'ok') {
            return this.restoreFailed(name, new RestoreError('RESTORE_PRE_BACKUP_FAILED', `복원 전 자동 백업이 실패해 복원하지 않았습니다: ${pre.error?.message ?? ''}`, pre.error?.hint ?? ''), startedAt, null, by);
          }
          preBackup = pre.file;
        }
        if (this.job) this.job.step = 'restore';
        log.warn('backup', `복원 시작: ${name} — 앱을 잠깐 멈춥니다`);
        const result = await runner.runMaintenance<RestoreResult>('restoring', async (connect) => {
          const target: RestoreTarget = { ...this.deps.restoreTarget(), connect: async () => connect() };
          return applyRestore(plan, target, { onStep: this.deps.onRestoreStep });
        });
        const entry: HistoryEntry = {
          id: `restore-${startedAt}`,
          type: 'restore',
          trigger: 'admin-restore',
          status: 'ok',
          startedAt,
          finishedAt: new Date().toISOString(),
          file: name,
          sizeBytes: null,
          files: result.files.written + result.files.same,
          error: null,
          warnings: result.warnings,
          pruned: [],
          detail: { ...result, preRestoreBackup: preBackup },
          ...(by ? { by } : {}),
        };
        this.record(entry);
        log.success('backup', `복원 완료: ${name} (표 ${result.tables}개·행 ${result.rows}개, 첨부 새로 씀 ${result.files.written}개)`);
        return entry;
      } catch (err) {
        return this.restoreFailed(name, err, startedAt, preBackup, by);
      } finally {
        this.job = null;
      }
    })();
    return { plan, done };
  }

  private restoreFailed(name: string, err: unknown, startedAt: string, preBackup: string | null, by: HistoryEntry['by'] = null): HistoryEntry {
    const e = err instanceof RestoreError ? err : new RestoreError('RESTORE_FAILED', (err as Error)?.message ?? String(err), '기존 데이터는 그대로입니다. 서버 로그를 확인하세요.');
    const entry: HistoryEntry = {
      id: `restore-${startedAt}`,
      type: 'restore',
      trigger: 'admin-restore',
      status: 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      file: name,
      sizeBytes: null,
      files: null,
      error: { code: e.code, message: e.message, hint: e.hint },
      warnings: [],
      pruned: [],
      detail: { rolledBack: e.rolledBack, preRestoreBackup: preBackup },
      ...(by ? { by } : {}),
    };
    this.record(entry);
    log.error('backup', `복원 실패 [${e.code}] ${e.message}`);
    return entry;
  }
}
