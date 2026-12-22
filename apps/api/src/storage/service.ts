import crypto from 'node:crypto';
import path from 'node:path';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { samePath } from '../config/data-paths';
import { redactSecrets } from '../integrations/service';
import { keyHint, type SecretBox, type SecretKeySource } from '../integrations/secret-box';
import { log } from '../middleware/logger';
import {
  assertValidKey,
  FolderDriver,
  S3Driver,
  StorageNotFoundError,
  StorageUnavailableError,
  type CheckStep,
  type S3Config,
  type StorageDriver,
} from './drivers';

// ── 파일 저장소 (단계 11) ──────────────────────────────────────
//
// 모듈은 파일을 직접 쓰지 않고 services.storage.put(모듈, 파일 종류, 내용)으로 저장한 뒤 돌려받은 ref만 자기 표에 넣는다.
//   - 어느 저장소에 쓸지는 규칙(storage_rules)으로 정한다: '<모듈>:<종류>' > '<모듈>' > '*'(기본) > 'local'.
//   - 파일마다 저장소 식별자와 키를 storage_files에 남긴다. 기본값을 바꿔도 옛 파일은 원래 저장소에서 열린다.
//   - 6단계까지 만든 영수증 키('uploads/ledger/receipts/<파일>')는 표에 없어도 'local' 저장소의 파일로 본다.
//     (옮기기 작업이 옮기면 그때 같은 ref로 표에 들어간다 — 모듈 표는 바뀌지 않음)
//   - 저장소에 연결하지 못하면 그 작업만 StorageUnavailableError로 실패하고(재시도 가능), 이유는 저장소별로 남겨
//     관리 상태 화면에 보인다. 다른 저장소의 파일과 앱의 나머지는 그대로 쓴다.
// 비밀값(S3 접근 키)은 외부 API 키와 같은 SecretBox로 암호화해 넣고, 화면·로그·응답에는 키 ID 끝자리 모양만 보인다.

export type BackendKind = 'local' | 'nas' | 's3';
export const LOCAL_BACKEND_ID = 'local';
export const LEGACY_LOCAL_REF_PREFIX = 'uploads/';
const FILE_REF_PREFIX = 'file:';

export interface FileKindDefinition {
  module: string;
  kind: string;
  /** 화면에 보일 이름 (예: 가계부 영수증) */
  label: string;
  /** 저장소 안 폴더 (기본: kind) — 키는 <모듈>/<폴더>/<uuid><확장자> */
  folder?: string;
  /** 이 모듈이 지금 쓰고 있는 ref 목록 (옮기기 작업이 표에 아직 없는 예전 ref를 찾을 때) */
  listRefs?: () => Promise<string[]>;
}

export interface NasConfig {
  path: string;
}

export interface BackendInput {
  name?: string;
  nas?: NasConfig;
  s3?: Partial<S3Config>;
  /** S3 접근 키 — 주면 바꾸고, 안 주면 그대로 */
  credentials?: { accessKeyId: string; secretAccessKey: string };
}

export type BackendState = 'ok' | 'error' | 'unknown';

export interface BackendInfo {
  id: string;
  kind: BackendKind;
  name: string;
  builtin: boolean;
  /** 화면에 보일 위치 (비밀값 없음) */
  location: string;
  config: NasConfig | S3Config | { path: string };
  credentials: { set: boolean; hint: string | null; readable: boolean } | null;
  state: BackendState;
  lastError: string | null;
  lastCheckedAt: string | null;
  lastOkAt: string | null;
  /** 표에 기록된 파일 (local은 표에 없는 예전 영수증 ref도 더함) */
  files: number;
  bytes: number;
  /** 이 저장소를 쓰는 규칙 */
  scopes: string[];
  isDefault: boolean;
}

export interface StoredFileLocation {
  ref: string;
  backendId: string;
  key: string;
  registered: boolean;
  module: string | null;
  kind: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  contentType: string | null;
}

interface BackendRow {
  id: string;
  kind: string;
  name: string;
  config: string;
  secret_ciphertext: string | null;
  secret_hint: string | null;
  created_at: string;
  updated_at: string;
  last_status: string | null;
  last_error: string | null;
  last_checked_at: string | null;
  last_ok_at: string | null;
}

interface FileRow {
  ref: string;
  backend_id: string;
  object_key: string;
  module: string;
  kind: string;
  size_bytes: unknown;
  sha256: string | null;
  content_type: string | null;
}

export class StorageError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z0-9-]{1,32}$/;
const PREFIX_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*\/)*$/;

function num(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0;
  return Number.isFinite(n) ? n : 0;
}

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** 확장자: 소문자·숫자 1~10자만, 아니면 .bin */
export function safeExtension(name: string): string {
  const ext = path.extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '.bin';
}

export function scopeOf(module: string, kind?: string): string {
  return kind ? `${module}:${kind}` : module;
}

export function validScope(scope: string): boolean {
  if (scope === '*') return true;
  const [m, k, extra] = scope.split(':');
  return extra === undefined && NAME_RE.test(m ?? '') && (k === undefined || NAME_RE.test(k));
}

/** 저장소 설정 한 줄 (storage_backends 행 — 백업 복원 때는 백업 안의 행) */
export interface BackendRowLike {
  id: string;
  kind: string;
  name: string;
  config: string;
  secret_ciphertext: string | null;
}

/**
 * 저장소 행으로 드라이버를 만든다. S3 키를 이 환경의 암호화 키로 풀지 못하면 StorageUnavailableError.
 * (StorageService와 백업 복원 미리보기가 함께 씀 — 복원할 때는 백업 안 저장소 설정이 새 환경에서 닿는지 본다)
 */
export function buildDriver(
  row: BackendRowLike,
  box: SecretBox,
  opts: Pick<StorageServiceOptions, 'localRoot' | 'timeoutMs' | 'fetchImpl'>,
): { driver: StorageDriver; secrets: string[] } {
  const id = row.id;
  const timeout = opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {};
  if (row.kind === 'local') {
    return { driver: new FolderDriver({ root: opts.localRoot, mounted: false, backendId: id, ...timeout }), secrets: [] };
  }
  if (row.kind === 'nas') {
    return { driver: new FolderDriver({ root: parseJson<NasConfig>(row.config, { path: '' }).path, mounted: true, backendId: id, ...timeout }), secrets: [] };
  }
  if (row.kind === 's3') {
    const plain = row.secret_ciphertext ? box.decrypt(row.secret_ciphertext) : null;
    const creds = plain ? parseJson<{ accessKeyId?: string; secretAccessKey?: string }>(plain, {}) : {};
    if (!creds.accessKeyId || !creds.secretAccessKey) {
      const e = new StorageUnavailableError(
        row.secret_ciphertext ? 'STORAGE_KEY_UNREADABLE' : 'STORAGE_KEY_MISSING',
        row.secret_ciphertext
          ? '저장된 S3 접근 키를 읽지 못합니다 (secret.key 또는 FIELDSTACK_SECRET_KEY가 바뀜) — 저장소 설정에서 키를 다시 넣으세요'
          : 'S3 접근 키가 없습니다 — 저장소 설정에서 넣으세요',
      );
      throw Object.assign(e, { backendId: id, backendName: row.name });
    }
    const driver = new S3Driver(parseJson<S3Config>(row.config, {} as S3Config), { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey }, {
      ...timeout,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    return { driver, secrets: [creds.accessKeyId, creds.secretAccessKey] };
  }
  throw Object.assign(new StorageUnavailableError('STORAGE_IO', `알 수 없는 저장소 종류: ${row.kind}`), { backendId: id, backendName: row.name });
}

export interface StorageServiceOptions {
  /** 'local' 저장소 폴더 (<데이터 루트>/uploads) */
  localRoot: string;
  now?: () => Date;
  /** 드라이버 작업 시간 제한 (시험에서 짧게) */
  timeoutMs?: number;
  /** S3 요청에 쓸 fetch (시험용) */
  fetchImpl?: typeof fetch;
}

export class StorageService {
  private readonly kinds = new Map<string, FileKindDefinition>();
  private readonly drivers = new Map<string, { stamp: string; driver: StorageDriver; secrets: string[] }>();
  private readonly now: () => Date;

  public constructor(
    private readonly db: DbProvider,
    private readonly box: SecretBox,
    private readonly opts: StorageServiceOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  public get keySource(): SecretKeySource {
    return this.box.source;
  }

  public get localRoot(): string {
    return this.opts.localRoot;
  }

  /** 'local' 저장소 행을 넣고, 서버가 꺼져 멈춘 옮기기 작업을 "중단됨"으로 표시한다 (마이그레이션 뒤 한 번) */
  public async init(): Promise<void> {
    const at = this.now().toISOString();
    await this.db.query(
      `INSERT INTO storage_backends (id, kind, name, config, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)
       ON CONFLICT (id) DO NOTHING`,
      [LOCAL_BACKEND_ID, 'local', '로컬 (데이터 폴더)', '{}', at],
    );
    await this.db.query(
      `UPDATE storage_moves SET status = 'interrupted', error = $1, updated_at = $2, finished_at = $2 WHERE status = 'running'`,
      ['서버가 작업 도중 꺼졌습니다. 전환 전이었으면 파일은 원래 저장소에서 그대로 열립니다. 다시 실행하면 이어서 합니다.', at],
    );
  }

  // ── 파일 종류 ────────────────────────────────────────────────

  public registerKind(def: FileKindDefinition): void {
    if (!NAME_RE.test(def.module) || !NAME_RE.test(def.kind)) throw new Error(`invalid file kind: ${def.module}:${def.kind}`);
    if (def.folder !== undefined && !NAME_RE.test(def.folder)) throw new Error(`invalid folder: ${def.folder}`);
    this.kinds.set(scopeOf(def.module, def.kind), def);
  }

  public listKinds(): { module: string; kind: string; label: string; scope: string }[] {
    return [...this.kinds.values()]
      .map((k) => ({ module: k.module, kind: k.kind, label: k.label, scope: scopeOf(k.module, k.kind) }))
      .sort((a, b) => a.scope.localeCompare(b.scope));
  }

  public kindsMatching(module?: string | null, kind?: string | null): FileKindDefinition[] {
    return [...this.kinds.values()].filter((k) => (!module || k.module === module) && (!kind || k.kind === kind));
  }

  // ── 저장소 목록·추가·수정 ─────────────────────────────────────

  private async rows(): Promise<BackendRow[]> {
    return this.db.query<BackendRow & Record<string, unknown>>('SELECT * FROM storage_backends ORDER BY created_at, id');
  }

  public async backendRow(id: string): Promise<BackendRow | null> {
    const rows = await this.db.query<BackendRow & Record<string, unknown>>('SELECT * FROM storage_backends WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  private configOf(row: BackendRow): NasConfig | S3Config | { path: string } {
    if (row.kind === 'local') return { path: this.opts.localRoot };
    return parseJson(row.config, {} as NasConfig | S3Config);
  }

  private locationOf(row: BackendRow): string {
    const cfg = this.configOf(row);
    if (row.kind === 's3') {
      const s3 = cfg as S3Config;
      return `${s3.endpoint} · 버킷 ${s3.bucket}${s3.prefix ? ` · ${s3.prefix}` : ''}`;
    }
    return (cfg as NasConfig).path;
  }

  public async rules(): Promise<{ scope: string; backendId: string; updatedAt: string }[]> {
    const rows = await this.db.query<{ scope: string; backend_id: string; updated_at: string }>(
      'SELECT scope, backend_id, updated_at FROM storage_rules ORDER BY scope',
    );
    return rows.map((r) => ({ scope: r.scope, backendId: r.backend_id, updatedAt: r.updated_at }));
  }

  public async defaultBackendId(): Promise<string> {
    const rows = await this.db.query<{ backend_id: string }>('SELECT backend_id FROM storage_rules WHERE scope = $1', ['*']);
    return rows[0]?.backend_id ?? LOCAL_BACKEND_ID;
  }

  public async listBackends(): Promise<BackendInfo[]> {
    const [rows, rules, counts] = await Promise.all([
      this.rows(),
      this.rules(),
      this.db.query<{ backend_id: string; n: unknown; b: unknown }>(
        'SELECT backend_id, COUNT(*) AS n, SUM(size_bytes) AS b FROM storage_files GROUP BY backend_id',
      ),
    ]);
    const defaultId = rules.find((r) => r.scope === '*')?.backendId ?? LOCAL_BACKEND_ID;
    const countMap = new Map(counts.map((c) => [c.backend_id, { n: num(c.n), b: num(c.b) }]));
    const implicit = await this.implicitLocalRefs().catch(() => [] as { ref: string }[]);
    return rows.map((row) => {
      const c = countMap.get(row.id) ?? { n: 0, b: 0 };
      const kind = row.kind as BackendKind;
      let credentials: BackendInfo['credentials'] = null;
      if (kind === 's3') {
        const readable = row.secret_ciphertext ? this.box.decrypt(row.secret_ciphertext) !== null : false;
        credentials = { set: Boolean(row.secret_ciphertext), hint: row.secret_hint, readable };
      }
      return {
        id: row.id,
        kind,
        name: row.name,
        builtin: row.id === LOCAL_BACKEND_ID,
        location: this.locationOf(row),
        config: this.configOf(row),
        credentials,
        state: row.last_status === 'ok' ? 'ok' : row.last_status === 'error' ? 'error' : 'unknown',
        lastError: row.last_error,
        lastCheckedAt: row.last_checked_at,
        lastOkAt: row.last_ok_at,
        files: c.n + (row.id === LOCAL_BACKEND_ID ? implicit.length : 0),
        bytes: c.b,
        scopes: rules.filter((r) => r.backendId === row.id).map((r) => r.scope),
        isDefault: row.id === defaultId,
      };
    });
  }

  private normalizeNas(input: NasConfig | undefined, selfId: string | null, others: BackendRow[]): NasConfig {
    const raw = input?.path?.trim() ?? '';
    if (!raw || !(path.isAbsolute(raw) || path.win32.isAbsolute(raw))) {
      throw new StorageError('STORAGE_INVALID', 'NAS 경로는 절대 경로여야 합니다 (예: /mnt/nas/fieldstack, \\\\nas\\share\\fieldstack, Z:\\fieldstack).');
    }
    const p = path.resolve(raw);
    const overlaps = (a: string, b: string) => {
      const rel = path.relative(a, b);
      return samePath(a, b) || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
    };
    if (overlaps(this.opts.localRoot, p) || overlaps(p, this.opts.localRoot)) {
      throw new StorageError('STORAGE_INVALID', `NAS 경로가 로컬 저장소 폴더(${this.opts.localRoot})와 겹칩니다.`);
    }
    for (const o of others) {
      if (o.kind !== 'nas' || o.id === selfId) continue;
      const op = parseJson<NasConfig>(o.config, { path: '' }).path;
      if (op && (overlaps(op, p) || overlaps(p, op))) {
        throw new StorageError('STORAGE_INVALID', `다른 NAS 저장소("${o.name}")의 경로와 겹칩니다.`);
      }
    }
    return { path: p };
  }

  private normalizeS3(input: Partial<S3Config> | undefined, prev: S3Config | null): S3Config {
    const merged = { ...(prev ?? {}), ...(input ?? {}) } as Partial<S3Config>;
    let endpoint: URL;
    try {
      endpoint = new URL(String(merged.endpoint ?? '').trim());
    } catch {
      throw new StorageError('STORAGE_INVALID', 'S3 엔드포인트 주소가 올바르지 않습니다 (예: https://s3.example.com, http://127.0.0.1:9000).');
    }
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new StorageError('STORAGE_INVALID', 'S3 엔드포인트는 http(s) 주소만 됩니다 (주소 안에 사용자·비밀번호·?쿼리 넣지 않기 — 키는 따로 입력).');
    }
    const bucket = String(merged.bucket ?? '').trim();
    if (!BUCKET_RE.test(bucket)) throw new StorageError('STORAGE_INVALID', '버킷 이름은 소문자·숫자·.·- 3~63자입니다.');
    const region = String(merged.region ?? '').trim() || 'us-east-1';
    if (!REGION_RE.test(region)) throw new StorageError('STORAGE_INVALID', '지역(region)은 소문자·숫자·- 만 됩니다 (예: us-east-1, auto).');
    let prefix = String(merged.prefix ?? '').trim().replace(/^\/+/, '');
    if (prefix && !prefix.endsWith('/')) prefix += '/';
    if (!PREFIX_RE.test(prefix)) throw new StorageError('STORAGE_INVALID', '버킷 안 경로(prefix)는 영문·숫자·._- 와 / 만 됩니다 (예: fieldstack/).');
    const ep = `${endpoint.protocol}//${endpoint.host}${endpoint.pathname.replace(/\/+$/, '')}`;
    return { endpoint: ep, region, bucket, pathStyle: merged.pathStyle !== false, prefix };
  }

  private encryptCredentials(creds: { accessKeyId: string; secretAccessKey: string }): { ciphertext: string; hint: string } {
    const accessKeyId = creds.accessKeyId.trim();
    const secretAccessKey = creds.secretAccessKey.trim();
    if (!accessKeyId || !secretAccessKey || accessKeyId.length > 256 || secretAccessKey.length > 512) {
      throw new StorageError('STORAGE_INVALID', '접근 키 ID와 비밀 키를 모두 넣으세요.');
    }
    return { ciphertext: this.box.encrypt(JSON.stringify({ accessKeyId, secretAccessKey })), hint: keyHint(accessKeyId) };
  }

  public async createBackend(kind: 'nas' | 's3', input: BackendInput): Promise<string> {
    const name = input.name?.trim() ?? '';
    if (!name || name.length > 60) throw new StorageError('STORAGE_INVALID', '이름은 1~60자입니다.');
    const others = await this.rows();
    const id = `${kind}-${crypto.randomBytes(3).toString('hex')}`;
    const at = this.now().toISOString();
    let config: NasConfig | S3Config;
    let secret: { ciphertext: string; hint: string } | null = null;
    if (kind === 'nas') {
      config = this.normalizeNas(input.nas, null, others);
    } else {
      config = this.normalizeS3(input.s3, null);
      if (!input.credentials) throw new StorageError('STORAGE_INVALID', 'S3 저장소에는 접근 키 ID와 비밀 키가 필요합니다.');
      secret = this.encryptCredentials(input.credentials);
    }
    await this.db.query(
      `INSERT INTO storage_backends (id, kind, name, config, secret_ciphertext, secret_hint, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [id, kind, name, JSON.stringify(config), secret?.ciphertext ?? null, secret?.hint ?? null, at],
    );
    return id;
  }

  public async updateBackend(id: string, input: BackendInput): Promise<void> {
    const row = await this.backendRow(id);
    if (!row) throw new StorageError('STORAGE_UNKNOWN', '알 수 없는 저장소입니다.', 404);
    if (row.kind === 'local' && (input.nas || input.s3 || input.credentials)) {
      throw new StorageError('STORAGE_INVALID', '로컬 저장소의 위치는 데이터 폴더로 정해져 있어 바꿀 수 없습니다.');
    }
    const name = input.name !== undefined ? input.name.trim() : row.name;
    if (!name || name.length > 60) throw new StorageError('STORAGE_INVALID', '이름은 1~60자입니다.');
    let config = row.config;
    let ciphertext = row.secret_ciphertext;
    let hint = row.secret_hint;
    if (row.kind === 'nas' && input.nas) config = JSON.stringify(this.normalizeNas(input.nas, id, await this.rows()));
    if (row.kind === 's3') {
      if (input.s3) config = JSON.stringify(this.normalizeS3(input.s3, parseJson<S3Config | null>(row.config, null)));
      if (input.credentials) {
        const s = this.encryptCredentials(input.credentials);
        ciphertext = s.ciphertext;
        hint = s.hint;
      }
    }
    const changedTarget = config !== row.config || ciphertext !== row.secret_ciphertext;
    await this.db.query(
      `UPDATE storage_backends SET name = $1, config = $2, secret_ciphertext = $3, secret_hint = $4, updated_at = $5
         ${changedTarget ? ", last_status = NULL, last_error = NULL" : ''} WHERE id = $6`,
      [name, config, ciphertext, hint, this.now().toISOString(), id],
    );
    this.drivers.delete(id);
  }

  public async deleteBackend(id: string): Promise<void> {
    if (id === LOCAL_BACKEND_ID) throw new StorageError('STORAGE_INVALID', '로컬 저장소는 지울 수 없습니다.');
    const row = await this.backendRow(id);
    if (!row) throw new StorageError('STORAGE_UNKNOWN', '알 수 없는 저장소입니다.', 404);
    const files = await this.db.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM storage_files WHERE backend_id = $1', [id]);
    if (num(files[0]?.n) > 0) {
      throw new StorageError('STORAGE_IN_USE', `이 저장소에 파일 ${num(files[0]?.n)}개가 기록돼 있어 지울 수 없습니다. 먼저 옮기기 작업으로 다른 저장소로 옮기세요.`, 409);
    }
    const rules = await this.db.query<{ scope: string }>('SELECT scope FROM storage_rules WHERE backend_id = $1', [id]);
    if (rules.length > 0) {
      throw new StorageError('STORAGE_IN_USE', `이 저장소를 쓰는 규칙이 있습니다 (${rules.map((r) => r.scope).join(', ')}). 규칙을 먼저 바꾸세요.`, 409);
    }
    const moves = await this.db.query<{ id: string }>(
      `SELECT id FROM storage_moves WHERE status = 'running' AND (from_backend = $1 OR to_backend = $1)`,
      [id],
    );
    if (moves.length > 0) throw new StorageError('STORAGE_IN_USE', '이 저장소를 쓰는 옮기기 작업이 진행 중입니다.', 409);
    await this.db.query('DELETE FROM storage_backends WHERE id = $1', [id]);
    this.drivers.delete(id);
  }

  // ── 규칙 (기본 저장소 · 모듈·파일 종류별 덮어쓰기) ─────────────────

  public async setRule(scope: string, backendId: string | null): Promise<void> {
    if (!validScope(scope)) throw new StorageError('STORAGE_INVALID', `잘못된 범위입니다: ${scope}`);
    if (backendId === null) {
      await this.db.query('DELETE FROM storage_rules WHERE scope = $1', [scope]);
      return;
    }
    if (!(await this.backendRow(backendId))) throw new StorageError('STORAGE_UNKNOWN', '알 수 없는 저장소입니다.', 404);
    const at = this.now().toISOString();
    await this.db.query(
      `INSERT INTO storage_rules (scope, backend_id, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (scope) DO UPDATE SET backend_id = $2, updated_at = $3`,
      [scope, backendId, at],
    );
  }

  /** 새 파일을 쓸 저장소: '<모듈>:<종류>' > '<모듈>' > '*' > local */
  public async targetFor(module: string, kind: string): Promise<{ backendId: string; scope: string }> {
    const scopes = [scopeOf(module, kind), module, '*'];
    const rows = await this.db.query<{ scope: string; backend_id: string }>(
      'SELECT scope, backend_id FROM storage_rules WHERE scope IN ($1, $2, $3)',
      scopes,
    );
    for (const s of scopes) {
      const hit = rows.find((r) => r.scope === s);
      if (hit) return { backendId: hit.backend_id, scope: s };
    }
    return { backendId: LOCAL_BACKEND_ID, scope: '(규칙 없음 — 로컬)' };
  }

  // ── 드라이버 · 상태 기록 ──────────────────────────────────────

  public async driverFor(id: string): Promise<{ driver: StorageDriver; row: BackendRow; secrets: string[] }> {
    const row = await this.backendRow(id);
    if (!row) {
      throw Object.assign(new StorageUnavailableError('STORAGE_IO', `저장소 "${id}" 설정이 없습니다 (지워졌을 수 있음)`), { backendId: id, backendName: id });
    }
    const stamp = `${row.updated_at}|${row.config}|${row.secret_ciphertext ?? ''}`;
    const cached = this.drivers.get(id);
    if (cached && cached.stamp === stamp) return { driver: cached.driver, row, secrets: cached.secrets };
    const { driver, secrets } = buildDriver(row, this.box, this.opts);
    this.drivers.set(id, { stamp, driver, secrets });
    return { driver, row, secrets };
  }

  /** 드라이버 작업 하나: 연결 문제면 저장소별 상태에 이유를 남기고 다시 던진다 */
  public async withBackend<T>(id: string, what: string, fn: (driver: StorageDriver) => Promise<T>): Promise<T> {
    let resolved: Awaited<ReturnType<StorageService['driverFor']>>;
    try {
      resolved = await this.driverFor(id);
    } catch (err) {
      if (err instanceof StorageUnavailableError) await this.recordFailure(id, err, []);
      throw err;
    }
    try {
      const out = await fn(resolved.driver);
      await this.recordOk(resolved.row);
      return out;
    } catch (err) {
      if (err instanceof StorageUnavailableError) {
        err.message = redactSecrets(err.message, resolved.secrets);
        err.backendId = id;
        err.backendName = resolved.row.name;
        log.warn('storage', `저장소 "${resolved.row.name}"(${id}) ${what} 실패: [${err.code}] ${err.message}`);
        await this.recordFailure(id, err, resolved.secrets);
      }
      throw err;
    }
  }

  private async recordFailure(id: string, err: StorageUnavailableError, secrets: string[]): Promise<void> {
    const at = this.now().toISOString();
    await this.db
      .query('UPDATE storage_backends SET last_status = $1, last_error = $2, last_checked_at = $3 WHERE id = $4', [
        'error',
        redactSecrets(`[${err.code}] ${err.message}`, secrets),
        at,
        id,
      ])
      .catch(() => undefined);
  }

  private async recordOk(row: BackendRow): Promise<void> {
    // 정상일 때는 상태가 바뀌었거나 1분이 지났을 때만 DB에 쓴다 (읽을 때마다 쓰지 않게)
    const at = this.now();
    if (row.last_status === 'ok' && row.last_ok_at && at.getTime() - new Date(row.last_ok_at).getTime() < 60_000) return;
    await this.db
      .query('UPDATE storage_backends SET last_status = $1, last_error = NULL, last_checked_at = $2, last_ok_at = $2 WHERE id = $3', [
        'ok',
        at.toISOString(),
        row.id,
      ])
      .catch(() => undefined);
  }

  /** 저장소 시험 (관리자 "시험" 버튼). NAS는 initialize면 표시 파일을 남긴다. */
  public async testBackend(id: string, opts: { initialize?: boolean } = {}): Promise<{ ok: boolean; steps: CheckStep[]; error: string | null; code: string | null }> {
    if (!(await this.backendRow(id))) throw new StorageError('STORAGE_UNKNOWN', '알 수 없는 저장소입니다.', 404);
    try {
      const steps = await this.withBackend(id, '시험', (d) => d.check(opts));
      return { ok: true, steps, error: null, code: null };
    } catch (err) {
      const steps = ((err as { steps?: CheckStep[] }).steps ?? []).map((s) => ({ ...s, ...(s.detail ? { detail: (err as Error).message } : {}) }));
      if (err instanceof StorageUnavailableError) return { ok: false, steps, error: err.message, code: err.code };
      throw err;
    }
  }

  // ── 파일 ─────────────────────────────────────────────────────

  public isManagedRef(ref: string | null | undefined): boolean {
    if (!ref) return false;
    return ref.startsWith(FILE_REF_PREFIX) || ref.replace(/\\/g, '/').startsWith(LEGACY_LOCAL_REF_PREFIX);
  }

  /** ref → 저장소·키. 표에 없으면 6단계 키('uploads/…')만 local로 본다. 모르는 ref는 null. */
  public async locate(ref: string): Promise<StoredFileLocation | null> {
    const rows = await this.db.query<FileRow & Record<string, unknown>>('SELECT * FROM storage_files WHERE ref = $1', [ref]);
    const row = rows[0];
    if (row) {
      return {
        ref,
        backendId: row.backend_id,
        key: row.object_key,
        registered: true,
        module: row.module,
        kind: row.kind,
        sizeBytes: row.size_bytes === null || row.size_bytes === undefined ? null : num(row.size_bytes),
        sha256: row.sha256,
        contentType: row.content_type,
      };
    }
    const norm = ref.replace(/\\/g, '/');
    if (norm.startsWith(LEGACY_LOCAL_REF_PREFIX)) {
      const key = norm.slice(LEGACY_LOCAL_REF_PREFIX.length);
      try {
        assertValidKey(key);
      } catch {
        return null;
      }
      return { ref, backendId: LOCAL_BACKEND_ID, key, registered: false, module: null, kind: null, sizeBytes: null, sha256: null, contentType: null };
    }
    return null;
  }

  /** 새 파일 저장 → 모듈 표에 넣을 ref. 저장소에 못 쓰면 StorageUnavailableError (아무것도 남지 않음). */
  public async put(
    module: string,
    kind: string,
    file: { data: Buffer; originalName: string; contentType?: string },
  ): Promise<{ ref: string; backendId: string; key: string }> {
    if (!NAME_RE.test(module) || !NAME_RE.test(kind)) throw new Error(`invalid file kind: ${module}:${kind}`);
    const def = this.kinds.get(scopeOf(module, kind));
    const id = crypto.randomUUID();
    const key = `${module}/${def?.folder ?? kind}/${id}${safeExtension(file.originalName)}`;
    const ref = `${FILE_REF_PREFIX}${id}`;
    const { backendId } = await this.targetFor(module, kind);
    await this.withBackend(backendId, '쓰기', (d) => d.put(key, file.data, file.contentType));
    const at = this.now().toISOString();
    try {
      await this.db.query(
        `INSERT INTO storage_files (ref, backend_id, object_key, module, kind, size_bytes, sha256, content_type, original_name, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
        [
          ref,
          backendId,
          key,
          module,
          kind,
          file.data.length,
          crypto.createHash('sha256').update(file.data).digest('hex'),
          file.contentType ?? null,
          path.basename(file.originalName).slice(0, 200),
          at,
        ],
      );
    } catch (err) {
      await this.withBackend(backendId, '정리', (d) => d.remove(key)).catch(() => undefined);
      throw err;
    }
    return { ref, backendId, key };
  }

  public async read(ref: string): Promise<{ data: Buffer; location: StoredFileLocation }> {
    const location = await this.locate(ref);
    if (!location) throw new StorageNotFoundError(ref);
    const data = await this.withBackend(location.backendId, '읽기', (d) => d.get(location.key));
    return { data, location };
  }

  /** 파일 지우기 (저장소 파일 + 기록). 저장소에 연결하지 못하면 실패하고 기록은 남는다 (다시 시도). */
  public async remove(ref: string): Promise<boolean> {
    const location = await this.locate(ref);
    if (!location) return false;
    await this.withBackend(location.backendId, '지우기', (d) => d.remove(location.key));
    if (location.registered) await this.db.query('DELETE FROM storage_files WHERE ref = $1', [ref]);
    return true;
  }

  /** 표에 없는 6단계 영수증 ref (모듈이 알려 준 것 중 'uploads/…') */
  public async implicitLocalRefs(module?: string | null, kind?: string | null): Promise<{ ref: string; key: string; module: string; kind: string }[]> {
    const out: { ref: string; key: string; module: string; kind: string }[] = [];
    const seen = new Set<string>();
    for (const def of this.kindsMatching(module, kind)) {
      if (!def.listRefs) continue;
      const refs = await def.listRefs();
      const candidates = refs.filter((r) => r && !r.startsWith(FILE_REF_PREFIX) && r.replace(/\\/g, '/').startsWith(LEGACY_LOCAL_REF_PREFIX));
      if (candidates.length === 0) continue;
      const registered = new Set<string>();
      for (let i = 0; i < candidates.length; i += 200) {
        const chunk = candidates.slice(i, i + 200);
        const rows = await this.db.query<{ ref: string }>(
          `SELECT ref FROM storage_files WHERE ref IN (${chunk.map((_, j) => `$${j + 1}`).join(', ')})`,
          chunk,
        );
        for (const r of rows) registered.add(r.ref);
      }
      for (const ref of candidates) {
        if (registered.has(ref) || seen.has(ref)) continue;
        const key = ref.replace(/\\/g, '/').slice(LEGACY_LOCAL_REF_PREFIX.length);
        try {
          assertValidKey(key);
        } catch {
          continue;
        }
        seen.add(ref);
        out.push({ ref, key, module: def.module, kind: def.kind });
      }
    }
    return out;
  }

  /** 관리 상태 화면: 저장소별 상태. 로컬·NAS는 지금 바로 짧게 시험하고, S3는 마지막 결과를 보인다 (요청을 늘리지 않게). */
  public async statusForScreen(): Promise<BackendInfo[]> {
    const rows = await this.rows();
    for (const row of rows) {
      if (row.kind === 's3') continue;
      await this.testBackend(row.id).catch(() => undefined);
    }
    return this.listBackends();
  }
}
