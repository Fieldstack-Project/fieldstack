/* eslint-disable no-console -- 명령줄 도구라 결과를 콘솔에 쓴다 */
import fs from 'node:fs';
import path from 'node:path';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { Settings } from '../config/settings';
import { SecretBox } from '../integrations/secret-box';
import { resolveModulesDir } from '../modules-dir';
import { applyRestore, inspectArchive, planRestore, RestoreError, type AttachmentMode, type RestorePlan } from '../backup/restore';
import {
  appendHistory,
  BackupError,
  createBackup,
  historyFromError,
  historyFromResult,
  listBackups,
  pruneBackups,
  readBackupSettings,
  type HistoryEntry,
} from '../backup/service';
import { restoreTargetFromSettings } from '../backup/target';
import { StorageService } from '../storage/service';

// ── fieldstack backup / restore / verify ──────────────────────────
//
// 서버가 돌고 있어도 백업은 됩니다 (SQLite는 VACUUM INTO, PostgreSQL은 한 읽기 전용 트랜잭션).
// 복원은 서버를 멈춘 뒤에만 (--force로 무시 가능). --yes가 없으면 미리보기만 보여 주고 멈춥니다.

export interface BackupCliOptions {
  settings: Settings;
  env: NodeJS.ProcessEnv;
  list: boolean;
}

export interface RestoreCliOptions {
  settings: Settings;
  env: NodeJS.ProcessEnv;
  cwd: string;
  file: string;
  dryRun: boolean;
  yes: boolean;
  preBackup: boolean;
  attachments: AttachmentMode;
  serverRunning: boolean;
  force: boolean;
}

export function migrationDirs(): { coreDir: string; modulesDir: string } {
  return { coreDir: path.join(__dirname, '..', 'migrations', 'core'), modulesDir: resolveModulesDir() };
}

function size(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export async function connectFromSettings(settings: Settings): Promise<DbProvider> {
  const core = await import('@fieldstack/core');
  if (settings.dbProvider.value === 'postgres') {
    const url = settings.databaseUrl.value;
    if (!url) throw new BackupError('BACKUP_DB_FAILED', 'DATABASE_URL이 없습니다.', 'PostgreSQL을 쓰면 DATABASE_URL을 설정하세요.');
    const db = new core.PostgresProvider({ connectionString: url });
    await db.connect();
    return db;
  }
  if (!fs.existsSync(settings.sqlitePath.value)) {
    throw new BackupError('BACKUP_DB_FAILED', `SQLite DB 파일이 없습니다: ${settings.sqlitePath.value}`, '설치를 마친 데이터 폴더인지 확인하세요 (FIELDSTACK_DATA_DIR).');
  }
  const db = new core.SqliteProvider({ connectionString: settings.sqlitePath.value });
  await db.connect();
  return db;
}

/** 백업 하나 만들기 (기록·보관 정리 포함). 성공하면 기록을, 실패하면 실패 기록을 돌려준다. */
async function backupOnce(settings: Settings, env: NodeJS.ProcessEnv, trigger: 'cli' | 'pre-restore'): Promise<HistoryEntry> {
  const startedAt = new Date().toISOString();
  const paths = settings.paths;
  let db: DbProvider | null = null;
  try {
    db = await connectFromSettings(settings);
    const secretBox = new SecretBox({ env, keyFile: paths.secretKeyFile });
    const storage = new StorageService(db, secretBox, { localRoot: paths.uploadsDir });
    const dirs = migrationDirs();
    const bset = readBackupSettings(paths);
    const result = await createBackup(
      {
        db,
        provider: settings.dbProvider.value,
        paths,
        backupDir: settings.backupDir.value,
        secretBox,
        storage,
        coreMigrationsDir: dirs.coreDir,
        modulesDir: dirs.modulesDir,
        env,
        includeSecretKey: bset.includeSecretKey,
        onStep: (step) => {
          if (process.stdout.isTTY) process.stdout.write(`  … ${step}\n`);
        },
      },
      trigger,
    );
    const pruned = pruneBackups(settings.backupDir.value, bset.retention);
    const entry = historyFromResult(result, startedAt, pruned);
    appendHistory(paths, entry);
    return entry;
  } catch (err) {
    const entry = historyFromError(err, trigger, startedAt);
    appendHistory(paths, entry);
    return entry;
  } finally {
    if (db) await db.disconnect().catch(() => undefined);
  }
}

export async function runBackupCommand(o: BackupCliOptions): Promise<number> {
  const dir = o.settings.backupDir.value;
  if (o.list) {
    const items = listBackups(dir);
    console.log(`백업 폴더: ${dir}`);
    if (items.length === 0) {
      console.log('백업이 없습니다.');
      return 0;
    }
    for (const b of items) {
      const s = b.sidecar;
      console.log(
        `${b.name}  ${size(b.sizeBytes)}  ${s ? `${s.finishedAt} · ${s.trigger} · ${s.dbProvider} · ${s.tableRows}행 · 첨부 ${s.files}개` : '(기록 없음 — 보관 개수에 세지 않음)'}`,
      );
    }
    return 0;
  }
  if (!fs.existsSync(o.settings.paths.lockFile)) {
    console.error('설치하지 않은 데이터 폴더입니다. 백업할 것이 없습니다.');
    console.error(`  데이터 폴더: ${o.settings.paths.root}`);
    return 1;
  }
  console.log(`Fieldstack 백업 → ${dir}`);
  const entry = await backupOnce(o.settings, o.env, 'cli');
  if (entry.status === 'ok') {
    console.log(`완료: ${entry.file} (${size(entry.sizeBytes)}, 첨부 ${entry.files ?? 0}개)`);
    for (const w of entry.warnings) console.log(`  주의: ${w}`);
    if (entry.pruned.length > 0) console.log(`  보관 규칙으로 지운 오래된 백업: ${entry.pruned.join(', ')}`);
    console.log('DB 비밀번호는 백업에 들어가지 않습니다. 키 파일(secret.key·jwt.key)은 설정에 따라 — 따로 보관하세요.');
    return 0;
  }
  console.error(`백업 실패 [${entry.error?.code}] ${entry.error?.message}`);
  if (entry.error?.hint) console.error(`  → ${entry.error.hint}`);
  console.error('이전 백업은 지우지 않았습니다.');
  return 1;
}

export async function runVerifyCommand(file: string): Promise<number> {
  if (!fs.existsSync(file)) {
    console.error(`파일이 없습니다: ${file}`);
    return 1;
  }
  const r = await inspectArchive(file);
  if (r.manifest) {
    const m = r.manifest;
    console.log(`백업 ${m.id} · ${m.createdAt} · 앱 ${m.app.version} · ${m.db.provider}`);
    console.log(`  표 ${m.db.tables.length}개 ${m.totals.tableRows}행 · 첨부 ${m.totals.files}개 (${size(m.totals.fileBytes)})`);
    for (const k of m.keys) console.log(`  키 ${k.name}: ${k.included ? '들어 있음' : '들어 있지 않음'} — ${k.ifMissing}`);
  }
  for (const w of r.warnings) console.log(`주의: ${w}`);
  if (r.problems.length > 0) {
    for (const p of r.problems) console.error(`문제: ${p}`);
    console.error('이 백업은 손상되었거나 완전하지 않습니다.');
    return 1;
  }
  console.log('모든 항목의 SHA-256이 manifest와 같습니다.');
  return 0;
}

const LEVEL_TEXT = { ok: '통과', info: '안내', warn: '주의', block: '막힘' } as const;

export function formatRestorePlan(plan: RestorePlan): string[] {
  const out: string[] = [];
  const m = plan.manifest;
  if (m) {
    out.push(`백업: ${path.basename(plan.file)} (${m.createdAt}, 앱 ${m.app.version}, ${m.db.provider})`);
    out.push(`  표 ${m.db.tables.length}개 ${m.totals.tableRows}행 · 첨부 ${m.totals.files}개 (${size(m.totals.fileBytes)})`);
  } else {
    out.push(`백업: ${path.basename(plan.file)} — 목록(manifest)을 읽지 못했습니다`);
  }
  out.push(`되살릴 곳: ${plan.target.db}`);
  out.push(`데이터 폴더: ${plan.target.dataDir}`);
  if (plan.target.existingTables) {
    out.push(`지금 DB 데이터(사용자 ${plan.target.existingUsers ?? '?'}명)는 백업 내용으로 바뀝니다.${plan.needsPreBackup ? ' 바꾸기 전에 자동 백업합니다.' : ''}`);
  }
  out.push('');
  for (const c of plan.checks) out.push(`[${LEVEL_TEXT[c.level]}] ${c.title}${c.detail ? ` — ${c.detail}` : ''}`);
  if (plan.backends.length > 0) {
    out.push('');
    out.push('첨부 파일:');
    for (const b of plan.backends) {
      out.push(
        `  ${b.name} (${b.kind}) ${b.files}개 ${size(b.bytes)} → ${b.restoreTo === 'local' ? '로컬' : '원래 저장소'}` +
          ` · 쓰기 ${b.write} / 같음 ${b.same} / 충돌 ${b.conflict}${b.reachable ? '' : ` · 닿지 않음${b.reason ? `: ${b.reason}` : ''}`}`,
      );
    }
  }
  if (plan.pendingMigrations > 0) out.push(`복원 뒤 마이그레이션 ${plan.pendingMigrations}개를 더 적용합니다.`);
  return out;
}

export async function runRestoreCommand(o: RestoreCliOptions): Promise<number> {
  const file = path.resolve(o.cwd, o.file);
  if (!fs.existsSync(file)) {
    console.error(`파일이 없습니다: ${file}`);
    return 1;
  }
  const target = restoreTargetFromSettings(o.settings, o.env, migrationDirs());
  console.log(o.dryRun ? 'Fieldstack 복원 — 미리보기 (아무것도 바꾸지 않습니다)' : 'Fieldstack 복원');
  console.log('');
  let plan: RestorePlan;
  try {
    plan = await planRestore(file, target, { attachments: o.attachments });
  } catch (err) {
    if (err instanceof RestoreError) {
      console.error(`미리보기 실패 [${err.code}] ${err.message}`);
      if (err.hint) console.error(`  → ${err.hint}`);
      return 1;
    }
    throw err;
  }
  for (const line of formatRestorePlan(plan)) console.log(line);
  console.log('');
  if (plan.blocked) {
    console.error('막힌 항목이 있어 복원할 수 없습니다. 아무것도 바꾸지 않았습니다.');
    return 2;
  }
  if (o.dryRun) {
    console.log('복원하려면 서버를 멈추고 --dry-run 대신 --yes를 붙여 다시 실행하세요.');
    return 0;
  }
  if (o.serverRunning && !o.force) {
    console.error('서버가 돌고 있어 멈췄습니다. 아무것도 바꾸지 않았습니다. (서버를 멈춘 뒤 다시 실행하거나, 관리자 화면 → 백업에서 복원하세요)');
    return 2;
  }
  if (!o.yes) {
    console.error('정말 복원하려면 --yes를 붙이세요. 아무것도 바꾸지 않았습니다.');
    return 2;
  }

  const startedAt = new Date().toISOString();
  let preBackup: string | null = null;
  if (plan.needsPreBackup && o.preBackup) {
    console.log('복원 전 자동 백업…');
    const pre = await backupOnce(o.settings, o.env, 'pre-restore');
    if (pre.status !== 'ok') {
      console.error(`복원 전 백업이 실패해 복원하지 않았습니다: [${pre.error?.code}] ${pre.error?.message}`);
      if (pre.error?.hint) console.error(`  → ${pre.error.hint}`);
      console.error('(--no-pre-backup으로 건너뛸 수 있지만, 지금 데이터를 되돌릴 방법이 없어집니다.)');
      return 1;
    }
    preBackup = pre.file;
    console.log(`  ${pre.file}`);
  }

  const record = (status: 'ok' | 'failed', extra: Partial<HistoryEntry>) =>
    appendHistory(o.settings.paths, {
      id: `restore-${startedAt}`,
      type: 'restore',
      trigger: 'cli-restore',
      status,
      startedAt,
      finishedAt: new Date().toISOString(),
      file: path.basename(file),
      sizeBytes: null,
      files: null,
      error: null,
      warnings: [],
      pruned: [],
      ...extra,
    });

  try {
    const result = await applyRestore(plan, target, {
      onStep: (step) => {
        if (process.stdout.isTTY) process.stdout.write(`  … ${step}\n`);
      },
    });
    record('ok', { files: result.files.written + result.files.same, warnings: result.warnings, detail: { ...result, preRestoreBackup: preBackup } });
    console.log('복원했습니다.');
    console.log(`  표 ${result.tables}개 · 행 ${result.rows}개 · 첨부 새로 씀 ${result.files.written}개, 이미 같음 ${result.files.same}개, 로컬로 ${result.files.toLocal}개`);
    if (result.previousDbFile) console.log(`  예전 DB 파일: ${result.previousDbFile}`);
    if (result.previousKeyFile) console.log(`  예전 secret.key: ${result.previousKeyFile}`);
    if (result.previousJwtKeyFile) console.log(`  예전 jwt.key: ${result.previousJwtKeyFile}`);
    if (result.remappedBackends.length > 0) console.log(`  로컬로 옮긴 저장소: ${result.remappedBackends.join(', ')}`);
    if (preBackup) console.log(`  복원 전 백업: ${preBackup}`);
    for (const w of result.warnings) console.log(`  주의: ${w}`);
    console.log('');
    console.log('서버를 시작하고 로그인·거래·첨부를 확인하세요.');
    return 0;
  } catch (err) {
    const e = err instanceof RestoreError ? err : new RestoreError('RESTORE_FAILED', (err as Error)?.message ?? String(err), '');
    record('failed', { error: { code: e.code, message: e.message, hint: e.hint }, detail: { rolledBack: e.rolledBack, preRestoreBackup: preBackup } });
    console.error(`복원 실패 [${e.code}] ${e.message}`);
    if (e.hint) console.error(`  → ${e.hint}`);
    if (e.rolledBack.length > 0) {
      console.error('되돌린 것:');
      for (const r of e.rolledBack) console.error(`  - ${r}`);
    }
    return 1;
  }
}
