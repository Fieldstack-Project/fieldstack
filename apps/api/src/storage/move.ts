import crypto from 'node:crypto';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { log } from '../middleware/logger';
import { StorageNotFoundError, StorageUnavailableError } from './drivers';
import { StorageError, type StorageService } from './service';

// ── 파일 옮기기 작업 ───────────────────────────────────────────
//
// 저장소 A의 파일을 저장소 B로 옮긴다 (모듈·파일 종류로 좁힐 수 있음). 순서:
//   1. 미리보기   — 옮길 파일 수·크기, 원본 없음, 대상에 이미 있음, 옮길 수 없는 예전 ref. 아무것도 바꾸지 않음.
//   2. 복사       — 원본을 읽어 대상의 같은 키에 쓴다. 대상에 같은 내용이 이미 있으면 건너뜀(다시 실행해도 중복 없음),
//                   다른 내용이 있으면 충돌로 멈춤(덮어쓰지 않음).
//   3. 검증       — 대상에서 다시 읽어 SHA-256·크기가 원본과 같은지.
//   4. 전환       — 한 트랜잭션으로 storage_files의 저장소 식별자를 바꾼다 (표에 없던 예전 영수증 ref는 같은 ref로 넣음).
//                   모듈 표(예: ledger_entries.receipt_path)는 바뀌지 않는다.
//   5. 원본       — 기본은 남긴다. 확인한 뒤 "원본 지우기"를 따로 눌러야 지운다(지우기 전에 대상 파일을 다시 확인).
// 전환 전에 실패하면 이번에 만든 복사본을 지우고 파일은 원래 저장소에서 그대로 열린다. 작업은 한 번에 하나만.

export interface MoveScope {
  from: string;
  to: string;
  module?: string | null;
  kind?: string | null;
}

export type MoveItemState = 'move' | 'target_has_copy' | 'source_missing';

export interface MoveItem {
  ref: string;
  key: string;
  module: string;
  kind: string;
  registered: boolean;
  sizeBytes: number | null;
  sha256: string | null;
  state: MoveItemState;
}

export interface MovePreview {
  scope: MoveScope;
  total: number;
  toMove: number;
  targetHasCopy: number;
  sourceMissing: number;
  bytes: number;
  sample: MoveItem[];
  /** 모듈이 알려 준 ref 중 이 작업으로 옮길 수 없는 것 (예전 위치 'data/…' — 이전 도구 migrate-data로 먼저) */
  unmanaged: number;
  problems: string[];
  canRun: boolean;
}

export type MoveStatus = 'running' | 'done' | 'failed' | 'interrupted';

export interface MoveJob {
  id: string;
  from: string;
  to: string;
  module: string | null;
  kind: string | null;
  status: MoveStatus;
  phase: string | null;
  total: number;
  done: number;
  bytes: number;
  error: string | null;
  result: MoveResult | null;
  sourceCleanup: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface MoveResult {
  switched: { ref: string; key: string; sha256: string; size: number }[];
  skippedMissing: string[];
  alreadyOnTarget: number;
  copied: number;
  /** 전환 뒤 원본 지우기 결과 */
  cleanup?: { deleted: number; kept: number; errors: string[]; at: string };
}

interface JobRow {
  id: string;
  from_backend: string;
  to_backend: string;
  scope_module: string | null;
  scope_kind: string | null;
  status: string;
  phase: string | null;
  total: unknown;
  done_count: unknown;
  total_bytes: unknown;
  error: string | null;
  result: string | null;
  source_cleanup: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

/** 시험용: 단계별로 일부러 실패시키기 */
export type MoveFaultHook = (phase: 'copy' | 'verify' | 'switch' | 'after-switch', index: number) => void | Promise<void>;

function num(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0;
  return Number.isFinite(n) ? n : 0;
}

function sha(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

const SAMPLE_SIZE = 50;

export class StorageMoveService {
  private running: Promise<void> | null = null;

  public constructor(
    private readonly db: DbProvider,
    private readonly storage: StorageService,
    private readonly opts: { now?: () => Date; fault?: MoveFaultHook } = {},
  ) {}

  private now(): Date {
    return this.opts.now ? this.opts.now() : new Date();
  }

  public get busy(): boolean {
    return this.running !== null;
  }

  /** 이 작업이 끝날 때까지 기다리기 (시험용) */
  public async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async validateScope(scope: MoveScope): Promise<void> {
    if (scope.from === scope.to) throw new StorageError('STORAGE_INVALID', '보낼 저장소와 받을 저장소가 같습니다.');
    if (!(await this.storage.backendRow(scope.from))) throw new StorageError('STORAGE_UNKNOWN', `알 수 없는 저장소: ${scope.from}`, 404);
    if (!(await this.storage.backendRow(scope.to))) throw new StorageError('STORAGE_UNKNOWN', `알 수 없는 저장소: ${scope.to}`, 404);
    if (scope.kind && !scope.module) throw new StorageError('STORAGE_INVALID', '파일 종류를 고르려면 모듈도 골라야 합니다.');
  }

  /** 옮길 후보: 표에서 from에 있는 파일 + (from이 local이면) 표에 없는 예전 영수증 ref */
  private async candidates(scope: MoveScope): Promise<{ items: Omit<MoveItem, 'state'>[]; unmanaged: number }> {
    const where = ['backend_id = $1'];
    const params: unknown[] = [scope.from];
    if (scope.module) {
      params.push(scope.module);
      where.push(`module = $${params.length}`);
    }
    if (scope.kind) {
      params.push(scope.kind);
      where.push(`kind = $${params.length}`);
    }
    const rows = await this.db.query<{ ref: string; object_key: string; module: string; kind: string; size_bytes: unknown; sha256: string | null }>(
      `SELECT ref, object_key, module, kind, size_bytes, sha256 FROM storage_files WHERE ${where.join(' AND ')} ORDER BY created_at, ref`,
      params,
    );
    const items: Omit<MoveItem, 'state'>[] = rows.map((r) => ({
      ref: r.ref,
      key: r.object_key,
      module: r.module,
      kind: r.kind,
      registered: true,
      sizeBytes: r.size_bytes === null || r.size_bytes === undefined ? null : num(r.size_bytes),
      sha256: r.sha256,
    }));
    let unmanaged = 0;
    for (const def of this.storage.kindsMatching(scope.module, scope.kind)) {
      if (!def.listRefs) continue;
      const refs = await def.listRefs();
      unmanaged += refs.filter((r) => r && !this.storage.isManagedRef(r)).length;
    }
    if (scope.from === 'local') {
      for (const r of await this.storage.implicitLocalRefs(scope.module, scope.kind)) {
        items.push({ ref: r.ref, key: r.key, module: r.module, kind: r.kind, registered: false, sizeBytes: null, sha256: null });
      }
    }
    return { items, unmanaged };
  }

  public async preview(scope: MoveScope): Promise<MovePreview> {
    await this.validateScope(scope);
    const problems: string[] = [];
    const { items, unmanaged } = await this.candidates(scope);
    const out: MoveItem[] = [];
    let sourceOk = true;
    let targetOk = true;
    try {
      await this.storage.withBackend(scope.from, '미리보기', async (d) => {
        for (const it of items) {
          const st = await d.stat(it.key);
          out.push({ ...it, sizeBytes: st ? st.size : it.sizeBytes, state: st ? 'move' : 'source_missing' });
        }
      });
    } catch (err) {
      if (!(err instanceof StorageUnavailableError)) throw err;
      sourceOk = false;
      problems.push(`보낼 저장소에 연결하지 못했습니다: ${err.message}`);
    }
    if (sourceOk) {
      try {
        await this.storage.withBackend(scope.to, '미리보기', async (d) => {
          for (const it of out) {
            if (it.state !== 'move') continue;
            if (await d.stat(it.key)) it.state = 'target_has_copy';
          }
        });
      } catch (err) {
        if (!(err instanceof StorageUnavailableError)) throw err;
        targetOk = false;
        problems.push(`받을 저장소에 연결하지 못했습니다: ${err.message}`);
      }
    }
    if (unmanaged > 0) {
      problems.push(`예전 위치(실행 폴더 data/…)를 가리키는 파일 ${unmanaged}개는 이 작업으로 옮기지 않습니다 — 먼저 이전 도구(pnpm fieldstack migrate-data)로 데이터 폴더로 옮기세요.`);
    }
    if (this.running) problems.push('다른 옮기기 작업이 진행 중입니다.');
    const list = sourceOk ? out : items.map((it) => ({ ...it, state: 'move' as const }));
    const toMove = list.filter((i) => i.state === 'move').length;
    const targetHasCopy = list.filter((i) => i.state === 'target_has_copy').length;
    const sourceMissing = list.filter((i) => i.state === 'source_missing').length;
    if (targetHasCopy > 0) {
      problems.push(`받을 저장소의 같은 위치에 이미 파일이 ${targetHasCopy}개 있습니다 — 내용이 같으면 복사를 건너뛰고, 다르면 덮어쓰지 않고 멈춥니다.`);
    }
    if (sourceMissing > 0) problems.push(`원본 파일이 없는 기록 ${sourceMissing}개는 건너뜁니다 (원래 저장소를 가리키는 그대로 둠).`);
    return {
      scope,
      total: list.length,
      toMove,
      targetHasCopy,
      sourceMissing,
      bytes: list.reduce((s, i) => s + (i.state === 'source_missing' ? 0 : i.sizeBytes ?? 0), 0),
      sample: list.slice(0, SAMPLE_SIZE),
      unmanaged,
      problems,
      canRun: sourceOk && targetOk && !this.running && toMove + targetHasCopy > 0,
    };
  }

  // ── 실행 ────────────────────────────────────────────────────

  /** 작업을 만들고 뒤에서 돌린다. 작업 ID를 바로 돌려준다. */
  public async start(scope: MoveScope): Promise<string> {
    await this.validateScope(scope);
    if (this.running) throw new StorageError('STORAGE_MOVE_BUSY', '다른 옮기기 작업이 진행 중입니다. 끝난 뒤 다시 시도하세요.', 409);
    const id = `mv-${crypto.randomUUID()}`;
    const at = this.now().toISOString();
    await this.db.query(
      `INSERT INTO storage_moves (id, from_backend, to_backend, scope_module, scope_kind, status, phase, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'running', 'plan', $6, $6)`,
      [id, scope.from, scope.to, scope.module ?? null, scope.kind ?? null, at],
    );
    const run = this.execute(id, scope)
      .catch((err: unknown) => log.error('storage', `옮기기 작업 ${id} 처리 중 오류`, err))
      .finally(() => {
        this.running = null;
      });
    this.running = run;
    return id;
  }

  private async progress(id: string, fields: { phase?: string; total?: number; done?: number; bytes?: number }): Promise<void> {
    const sets: string[] = ['updated_at = $1'];
    const params: unknown[] = [this.now().toISOString()];
    const add = (col: string, v: unknown) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    if (fields.phase !== undefined) add('phase', fields.phase);
    if (fields.total !== undefined) add('total', fields.total);
    if (fields.done !== undefined) add('done_count', fields.done);
    if (fields.bytes !== undefined) add('total_bytes', fields.bytes);
    params.push(id);
    await this.db.query(`UPDATE storage_moves SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
  }

  private async finish(id: string, status: MoveStatus, error: string | null, result: MoveResult | null): Promise<void> {
    const at = this.now().toISOString();
    await this.db.query(
      'UPDATE storage_moves SET status = $1, error = $2, result = $3, updated_at = $4, finished_at = $4, source_cleanup = $5 WHERE id = $6',
      [status, error, result ? JSON.stringify(result) : null, at, status === 'done' && result && result.switched.length > 0 ? 'kept' : null, id],
    );
  }

  private async execute(id: string, scope: MoveScope): Promise<void> {
    const fault = this.opts.fault;
    const created: string[] = [];
    const result: MoveResult = { switched: [], skippedMissing: [], alreadyOnTarget: 0, copied: 0 };
    let switched = false;
    try {
      const { items } = await this.candidates(scope);
      await this.progress(id, { phase: 'copy', total: items.length, done: 0 });
      const ready: { item: Omit<MoveItem, 'state'>; sha256: string; size: number }[] = [];
      let bytes = 0;

      // 2. 복사
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        await fault?.('copy', i);
        let data: Buffer;
        try {
          data = await this.storage.withBackend(scope.from, '옮기기(읽기)', (d) => d.get(it.key));
        } catch (err) {
          if (err instanceof StorageNotFoundError) {
            result.skippedMissing.push(it.ref);
            continue;
          }
          throw err;
        }
        const hash = sha(data);
        if (it.sha256 && it.sha256 !== hash) {
          throw new Error(`원본 파일 내용이 기록과 다릅니다 (${it.key}) — 원본이 손상됐을 수 있어 멈춥니다.`);
        }
        const existing = await this.storage.withBackend(scope.to, '옮기기(확인)', async (d) => {
          const st = await d.stat(it.key);
          return st ? d.get(it.key) : null;
        });
        if (existing) {
          if (sha(existing) !== hash) {
            throw new Error(`받을 저장소의 같은 위치(${it.key})에 다른 파일이 있습니다 — 덮어쓰지 않고 멈춥니다.`);
          }
          result.alreadyOnTarget += 1;
        } else {
          await this.storage.withBackend(scope.to, '옮기기(쓰기)', (d) => d.put(it.key, data));
          created.push(it.key);
          result.copied += 1;
        }
        ready.push({ item: it, sha256: hash, size: data.length });
        bytes += data.length;
        await this.progress(id, { done: i + 1, bytes });
      }

      // 3. 검증
      await this.progress(id, { phase: 'verify', done: 0 });
      for (let i = 0; i < ready.length; i++) {
        const r = ready[i]!;
        await fault?.('verify', i);
        const back = await this.storage.withBackend(scope.to, '옮기기(검증)', (d) => d.get(r.item.key));
        if (back.length !== r.size || sha(back) !== r.sha256) {
          throw new Error(`받을 저장소에서 다시 읽은 파일이 원본과 다릅니다 (${r.item.key}).`);
        }
        await this.progress(id, { done: i + 1 });
      }

      // 4. 전환 (한 트랜잭션)
      await this.progress(id, { phase: 'switch' });
      const at = this.now().toISOString();
      const notSwitched: string[] = [];
      await this.db.transaction(async (tx) => {
        for (let i = 0; i < ready.length; i++) {
          const r = ready[i]!;
          await fault?.('switch', i);
          let rows: { ref: string }[];
          if (r.item.registered) {
            rows = await tx.query<{ ref: string }>(
              `UPDATE storage_files SET backend_id = $1, sha256 = $2, size_bytes = $3, updated_at = $4
               WHERE ref = $5 AND backend_id = $6 AND object_key = $7 RETURNING ref`,
              [scope.to, r.sha256, r.size, at, r.item.ref, scope.from, r.item.key],
            );
          } else {
            rows = await tx.query<{ ref: string }>(
              `INSERT INTO storage_files (ref, backend_id, object_key, module, kind, size_bytes, sha256, content_type, original_name, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, $8, $8) ON CONFLICT (ref) DO NOTHING RETURNING ref`,
              [r.item.ref, scope.to, r.item.key, r.item.module, r.item.kind, r.size, r.sha256, at],
            );
          }
          if (rows.length === 0) notSwitched.push(r.item.key);
          else result.switched.push({ ref: r.item.ref, key: r.item.key, sha256: r.sha256, size: r.size });
        }
      });
      switched = true;

      // 옮기는 동안 지워진 파일: 이번에 만든 복사본만 치운다
      for (const key of notSwitched) {
        if (created.includes(key)) await this.storage.withBackend(scope.to, '정리', (d) => d.remove(key)).catch(() => undefined);
      }
      await fault?.('after-switch', 0);
      await this.progress(id, { phase: 'done', done: result.switched.length });
      await this.finish(id, 'done', null, result);
      log.info('storage', `옮기기 작업 ${id}: ${scope.from} → ${scope.to} 전환 ${result.switched.length}개 (복사 ${result.copied}, 이미 있음 ${result.alreadyOnTarget}, 원본 없음 ${result.skippedMissing.length}) — 원본은 남김`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (switched) {
        // 전환은 끝났다 — 파일은 새 저장소에서 열린다. 기록만 남긴다.
        await this.progress(id, { phase: 'done', done: result.switched.length }).catch(() => undefined);
        await this.finish(id, 'done', `전환 뒤 마무리 중 오류: ${message}`, result).catch(() => undefined);
        return;
      }
      // 전환 전 실패: 이번에 만든 복사본만 지운다 → 파일은 원래 저장소에서 그대로
      const cleanupErrors: string[] = [];
      for (const key of created) {
        try {
          await this.storage.withBackend(scope.to, '되돌리기', (d) => d.remove(key));
        } catch (e) {
          cleanupErrors.push(`${key}: ${(e as Error).message}`);
        }
      }
      const note = cleanupErrors.length > 0 ? ` (복사본 ${cleanupErrors.length}개를 지우지 못해 받을 저장소에 남았습니다 — 다시 실행하면 같은 파일로 보고 이어서 합니다)` : '';
      log.warn('storage', `옮기기 작업 ${id} 실패(전환 전): ${message}`);
      await this.finish(id, 'failed', `${message}${note} — 전환 전에 멈췄습니다. 파일은 원래 저장소에서 그대로 열립니다. 고친 뒤 다시 실행하세요.`, { ...result, switched: [] });
    }
  }

  // ── 조회 ────────────────────────────────────────────────────

  private toJob(r: JobRow): MoveJob {
    return {
      id: r.id,
      from: r.from_backend,
      to: r.to_backend,
      module: r.scope_module,
      kind: r.scope_kind,
      status: r.status as MoveStatus,
      phase: r.phase,
      total: num(r.total),
      done: num(r.done_count),
      bytes: num(r.total_bytes),
      error: r.error,
      result: r.result ? (JSON.parse(r.result) as MoveResult) : null,
      sourceCleanup: r.source_cleanup,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      finishedAt: r.finished_at,
    };
  }

  public async get(id: string): Promise<MoveJob | null> {
    const rows = await this.db.query<JobRow & Record<string, unknown>>('SELECT * FROM storage_moves WHERE id = $1', [id]);
    return rows[0] ? this.toJob(rows[0]) : null;
  }

  public async list(limit = 20): Promise<MoveJob[]> {
    const rows = await this.db.query<JobRow & Record<string, unknown>>(
      `SELECT * FROM storage_moves ORDER BY created_at DESC, id DESC LIMIT ${Math.max(1, Math.min(100, Math.floor(limit)))}`,
    );
    return rows.map((r) => this.toJob(r));
  }

  // ── 원본 지우기 (확인 후, 따로) ─────────────────────────────────

  /**
   * 끝난 작업의 원본을 지운다. 파일마다: 기록이 지금도 받은 저장소를 가리키고, 받은 저장소의 파일이 기록한 해시와 같고,
   * 원본도 같은 내용일 때만 지운다. 하나라도 맞지 않으면 그 원본은 남긴다.
   */
  public async cleanupSource(id: string, opts: { dryRun?: boolean } = {}): Promise<{ deletable: number; kept: number; deleted: number; errors: string[] }> {
    const job = await this.get(id);
    if (!job) throw new StorageError('STORAGE_UNKNOWN', '알 수 없는 작업입니다.', 404);
    if (job.status !== 'done' || !job.result) throw new StorageError('STORAGE_INVALID', '끝난(전환된) 작업만 원본을 지울 수 있습니다.');
    if (this.running) throw new StorageError('STORAGE_MOVE_BUSY', '옮기기 작업이 진행 중입니다. 끝난 뒤 다시 시도하세요.', 409);
    const errors: string[] = [];
    let deletable = 0;
    let kept = 0;
    let deleted = 0;
    for (const f of job.result.switched) {
      try {
        const loc = await this.storage.locate(f.ref);
        if (!loc || loc.backendId !== job.to || loc.key !== f.key) {
          kept += 1;
          continue;
        }
        const target = await this.storage.withBackend(job.to, '원본 지우기(확인)', (d) => d.get(f.key));
        if (sha(target) !== f.sha256) {
          kept += 1;
          errors.push(`${f.key}: 받은 저장소의 파일이 옮길 때와 달라 원본을 남김`);
          continue;
        }
        const source = await this.storage
          .withBackend(job.from, '원본 지우기(확인)', (d) => d.get(f.key))
          .catch((err: unknown) => {
            if (err instanceof StorageNotFoundError) return null;
            throw err;
          });
        if (!source) continue; // 이미 없음
        if (sha(source) !== f.sha256) {
          kept += 1;
          errors.push(`${f.key}: 원본 내용이 옮길 때와 달라 남김`);
          continue;
        }
        deletable += 1;
        if (!opts.dryRun) {
          await this.storage.withBackend(job.from, '원본 지우기', (d) => d.remove(f.key));
          deleted += 1;
        }
      } catch (err) {
        kept += 1;
        errors.push(`${f.key}: ${(err as Error).message}`);
      }
    }
    if (!opts.dryRun) {
      const result: MoveResult = { ...job.result, cleanup: { deleted, kept, errors: errors.slice(0, 50), at: this.now().toISOString() } };
      await this.db.query('UPDATE storage_moves SET result = $1, source_cleanup = $2, updated_at = $3 WHERE id = $4', [
        JSON.stringify(result),
        errors.length > 0 || kept > 0 ? 'partial' : 'deleted',
        this.now().toISOString(),
        id,
      ]);
    }
    return { deletable, kept, deleted, errors };
  }
}
