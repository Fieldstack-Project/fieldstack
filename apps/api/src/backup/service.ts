import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { PRIVATE_FILE_MODE, writeFileAtomic, type DataPaths } from '../config/data-paths';
import { envValue } from '../config/env-names';
import { readJwtKeyFile } from '../config/jwt-secrets';
import type { SecretBox } from '../integrations/secret-box';
import { StorageNotFoundError, StorageUnavailableError } from '../storage/drivers';
import type { StorageService } from '../storage/service';
import { diskOf, readRelease } from '../system-status';
import { readAppVersion } from '../version';
import {
  appliedMigrations,
  countRows,
  dumpPostgres,
  encodePgTable,
  fileSha256,
  listTables,
  migrationFilePath,
  snapshotSqlite,
  sqliteIntegrity,
} from './db-dump';
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  CONFIG_ENTRY,
  filesEntry,
  HEADER_ENTRY,
  JWT_KEY_ENTRY,
  MANIFEST_ENTRY,
  PG_ENTRY_PREFIX,
  SECRET_KEY_ENTRY,
  SQLITE_ENTRY,
  type BackupHeader,
  type BackupManifest,
  type BackupSidecar,
  type BackupTrigger,
  type ManifestFile,
  type ManifestKeyNote,
  type ManifestMissingFile,
} from './manifest';
import { TarGzWriter } from './tar';

// ── 백업 만들기 · 목록 · 보관 정리 · 기록 (단계 12) ─────────────────
//
// 백업 하나에 들어가는 것 (manifest.ts): 앱·모듈 버전, DB 유형과 DB 전체(SQLite 일관된 사본 / PostgreSQL 표 전체),
// 설정 파일(DB 비밀번호는 지움), storage_* 표(DB 안), 모든 저장소(로컬·NAS·S3)의 첨부 파일 내용과 목록·SHA-256.
// 들어가지 않는 것: DB 비밀번호, 터널 토큰, 환경변수로 정한 키, 키 파일 secret.key·jwt.key(기본 — 설정에서 둘 다 넣도록 바꿀 수 있음).
//   → 매니페스트의 keys에 "따로 보관할 키"와 지문(같은 키인지 확인용)을 적는다.
// NAS·S3에 닿지 않으면 그 백업은 실패한다 (첨부를 빼먹은 백업을 "성공"으로 남기지 않음). 직전 정상 백업은 그대로 둔다.
// 보관 정리는 백업이 성공한 뒤에만, 성공한 백업만 센다 — 실패가 이어져도 마지막 정상 백업은 지우지 않는다.

export const BACKUP_FILE_RE = /^fieldstack-backup-(\d{8}-\d{6})-([0-9a-f]{4})\.tar\.gz$/;
const PARTIAL_SUFFIX = '.partial';
const HISTORY_LIMIT = 200;
/** 백업을 시작하기 전에 남아 있어야 하는 여유 공간 (예상 크기 + 이만큼) */
const SPACE_MARGIN = 64 * 1024 * 1024;

export class BackupError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly hint: string,
  ) {
    super(message);
    this.name = 'BackupError';
  }
}

export interface BackupContext {
  db: DbProvider;
  provider: 'sqlite' | 'postgres';
  paths: DataPaths;
  backupDir: string;
  secretBox: SecretBox;
  storage: StorageService;
  coreMigrationsDir: string;
  modulesDir: string;
  env: NodeJS.ProcessEnv;
  /** secret.key 파일을 백업에 넣을지 (기본 false) */
  includeSecretKey: boolean;
  now?: () => Date;
  /** 시험용: 단계마다 */
  onStep?: (step: string) => void | Promise<void>;
}

export interface BackupResult {
  file: string;
  sidecar: BackupSidecar;
  manifest: BackupManifest;
}

// ── 설정 (예약·보관) ─────────────────────────────────────────

export interface BackupSettings {
  schedule: { enabled: boolean; cron: string; timezone: string };
  retention: { keepLast: number; maxAgeDays: number | null };
  includeSecretKey: boolean;
}

export function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function defaultBackupSettings(): BackupSettings {
  return {
    schedule: { enabled: true, cron: '30 3 * * *', timezone: defaultTimezone() },
    retention: { keepLast: 7, maxAgeDays: 30 },
    includeSecretKey: false,
  };
}

export function settingsFile(paths: DataPaths): string {
  return path.join(paths.root, 'backup-settings.json');
}

export function historyFile(paths: DataPaths): string {
  return path.join(paths.root, 'backup-history.json');
}

export function readBackupSettings(paths: DataPaths): BackupSettings {
  const d = defaultBackupSettings();
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(paths), 'utf-8')) as Partial<BackupSettings>;
    const keep = Number(raw.retention?.keepLast);
    const age = raw.retention?.maxAgeDays;
    return {
      schedule: {
        enabled: typeof raw.schedule?.enabled === 'boolean' ? raw.schedule.enabled : d.schedule.enabled,
        cron: typeof raw.schedule?.cron === 'string' && raw.schedule.cron.trim() ? raw.schedule.cron.trim() : d.schedule.cron,
        timezone: typeof raw.schedule?.timezone === 'string' && raw.schedule.timezone ? raw.schedule.timezone : d.schedule.timezone,
      },
      retention: {
        keepLast: Number.isInteger(keep) && keep >= 1 ? Math.min(keep, 1000) : d.retention.keepLast,
        maxAgeDays: age === null ? null : Number.isInteger(Number(age)) && Number(age) >= 1 ? Math.min(Number(age), 3650) : d.retention.maxAgeDays,
      },
      includeSecretKey: typeof raw.includeSecretKey === 'boolean' ? raw.includeSecretKey : d.includeSecretKey,
    };
  } catch {
    return d;
  }
}

export function writeBackupSettings(paths: DataPaths, s: BackupSettings): void {
  writeFileAtomic(settingsFile(paths), JSON.stringify(s, null, 2), { mode: PRIVATE_FILE_MODE });
}

// ── 기록 ─────────────────────────────────────────────────────

export interface HistoryEntry {
  id: string;
  type: 'backup' | 'restore';
  trigger: BackupTrigger | 'cli-restore' | 'admin-restore';
  status: 'ok' | 'failed';
  startedAt: string;
  finishedAt: string;
  file: string | null;
  sizeBytes: number | null;
  files: number | null;
  error: { code: string; message: string; hint: string } | null;
  warnings: string[];
  pruned: string[];
  /** 복원: 결과 요약 */
  detail?: Record<string, unknown>;
  /** 관리자 화면에서 시작한 경우 그 사람 (감사 로그용 — 예약·명령줄은 없음) */
  by?: { userId: string | null; email: string | null } | null;
}

export function readHistory(paths: DataPaths): HistoryEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(historyFile(paths), 'utf-8')) as unknown;
    return Array.isArray(raw) ? (raw as HistoryEntry[]) : [];
  } catch {
    return [];
  }
}

export function appendHistory(paths: DataPaths, entry: HistoryEntry): void {
  const all = [entry, ...readHistory(paths).filter((e) => e.id !== entry.id || e.type !== entry.type)].slice(0, HISTORY_LIMIT);
  try {
    writeFileAtomic(historyFile(paths), JSON.stringify(all, null, 2), { mode: PRIVATE_FILE_MODE });
  } catch {
    // 데이터 폴더에 못 쓰면 기록만 못 남김 (백업 결과는 응답·로그로 알림)
  }
}

// ── 목록 ─────────────────────────────────────────────────────

export interface BackupListItem {
  file: string;
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  /** 옆의 요약 파일 (없으면 null — 다른 곳에서 복사해 온 묶음 등. 미리보기로 확인) */
  sidecar: BackupSidecar | null;
}

export function listBackups(backupDir: string): BackupListItem[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(backupDir);
  } catch {
    return [];
  }
  const out: BackupListItem[] = [];
  for (const name of names) {
    if (!BACKUP_FILE_RE.test(name)) continue;
    const file = path.join(backupDir, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    let sidecar: BackupSidecar | null = null;
    try {
      const raw = JSON.parse(fs.readFileSync(`${file}.json`, 'utf-8')) as BackupSidecar;
      if (raw.format === BACKUP_FORMAT && raw.file === name) sidecar = raw;
    } catch {
      sidecar = null;
    }
    out.push({ file, name, sizeBytes: st.size, modifiedAt: st.mtime.toISOString(), sidecar });
  }
  return out.sort((a, b) => (b.sidecar?.createdAt ?? b.modifiedAt).localeCompare(a.sidecar?.createdAt ?? a.modifiedAt));
}

/** 이름이 이 폴더의 백업 묶음인지 확인하고 전체 경로를 돌려준다 (경로 넘어가기 막기) */
export function resolveBackupName(backupDir: string, name: string): string | null {
  if (!BACKUP_FILE_RE.test(name)) return null;
  const file = path.join(backupDir, name);
  return fs.existsSync(file) ? file : null;
}

// ── 보관 정리 ─────────────────────────────────────────────────

/**
 * 성공한 백업(요약 파일이 있는 묶음)만 세어 정리한다. 가장 새 정상 백업은 기간이 지나도 지우지 않는다.
 * 요약 파일이 없는 묶음(밖에서 가져온 것)은 건드리지 않는다.
 */
export function pruneBackups(backupDir: string, retention: BackupSettings['retention'], now: Date = new Date()): string[] {
  const ok = listBackups(backupDir).filter((b) => b.sidecar);
  const removed: string[] = [];
  ok.forEach((b, index) => {
    if (index === 0) return; // 가장 새 정상 백업은 늘 남긴다
    const tooMany = index >= retention.keepLast;
    const ageDays = (now.getTime() - new Date(b.sidecar!.createdAt).getTime()) / 86_400_000;
    const tooOld = retention.maxAgeDays !== null && ageDays > retention.maxAgeDays;
    if (!tooMany && !tooOld) return;
    try {
      fs.rmSync(b.file, { force: true });
      fs.rmSync(`${b.file}.json`, { force: true });
      removed.push(b.name);
    } catch {
      // 못 지우면 다음에 다시
    }
  });
  return removed;
}

const TMP_PREFIX = '.backup-tmp-';

/** 꺼진 서버·실패가 남긴 .partial·임시 폴더 정리 (1시간 넘은 것만) */
function removeStalePartials(backupDir: string, now: Date): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(backupDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(PARTIAL_SUFFIX) && !name.startsWith('.tmp-') && !name.startsWith(TMP_PREFIX)) continue;
    const p = path.join(backupDir, name);
    try {
      if (now.getTime() - fs.statSync(p).mtimeMs > 3_600_000) fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // 무시
    }
  }
}

// ── 백업 만들기 ───────────────────────────────────────────────

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

function num(v: unknown): number {
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function fsFailure(err: unknown, where: string): BackupError {
  const code = (err as NodeJS.ErrnoException)?.code ?? '';
  if (code === 'ENOSPC') {
    return new BackupError('BACKUP_NO_SPACE', `백업 폴더의 디스크 공간이 없습니다 (${where})`, '공간을 비우거나 FIELDSTACK_BACKUP_DIR을 더 큰 디스크로 바꾸세요. 쓰던 백업 파일은 지웠고, 이전 정상 백업은 그대로입니다.');
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new BackupError('BACKUP_DIR_NOT_WRITABLE', `백업 폴더에 쓸 수 없습니다 (${where}, ${code})`, '백업 폴더의 소유자·권한을 서버 실행 사용자에 맞추세요 (리눅스 직접 설치는 fieldstack, Docker 이미지는 node).');
  }
  return new BackupError('BACKUP_WRITE_FAILED', `백업 파일을 쓰지 못했습니다 (${where}${code ? `, ${code}` : ''}): ${(err as Error)?.message ?? String(err)}`, '서버 로그를 확인하세요. 이전 정상 백업은 그대로입니다.');
}

interface DbInfo {
  migrations: { id: number; module: string; filename: string }[];
  tables: { name: string; rows: number }[];
  backends: { id: string; kind: string; name: string; config: string }[];
  files: { ref: string; backend_id: string; object_key: string; module: string; kind: string; size_bytes: unknown; sha256: string | null }[];
  rules: { scope: string; backend_id: string }[];
  installId: string | null;
}

async function tryQuery<T extends Record<string, unknown>>(db: DbProvider, sql: string): Promise<T[]> {
  try {
    return await db.query<T>(sql);
  } catch {
    return [];
  }
}

async function collectDbInfo(db: DbProvider): Promise<DbInfo> {
  const tables = await countRows(db, await listTables(db));
  const has = (t: string) => tables.some((x) => x.name === t);
  const install = has('system_settings')
    ? await tryQuery<{ value: string }>(db, "SELECT value FROM system_settings WHERE key = 'install_id'")
    : [];
  return {
    migrations: await appliedMigrations(db),
    tables,
    backends: has('storage_backends') ? await tryQuery(db, 'SELECT id, kind, name, config FROM storage_backends ORDER BY id') : [],
    files: has('storage_files')
      ? await tryQuery(db, 'SELECT ref, backend_id, object_key, module, kind, size_bytes, sha256 FROM storage_files ORDER BY ref')
      : [],
    rules: has('storage_rules') ? await tryQuery(db, 'SELECT scope, backend_id FROM storage_rules ORDER BY scope') : [],
    installId: install[0]?.value ?? null,
  };
}

/** 로컬 저장소 폴더(<데이터 루트>/uploads)의 모든 파일 (시험 파일·임시 파일·표시 파일 빼고) */
function walkLocal(root: string): { key: string; file: string }[] {
  const out: { key: string; file: string }[] = [];
  const stack: string[] = [''];
  while (stack.length > 0) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.name.startsWith('.') || e.name.endsWith('.tmp')) continue;
      if (e.isDirectory()) stack.push(childRel);
      else if (e.isFile()) out.push({ key: childRel, file: path.join(root, ...childRel.split('/')) });
    }
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

function readModules(modulesDir: string): BackupManifest['modules'] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(modulesDir);
  } catch {
    return [];
  }
  const out: BackupManifest['modules'] = [];
  for (const n of names.sort()) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(modulesDir, n, 'module.json'), 'utf-8')) as { name?: string; version?: string; enabled?: boolean };
      out.push({ name: m.name ?? n, version: m.version ?? '?', enabled: m.enabled !== false });
    } catch {
      // module.json이 없거나 깨짐 — 목록에서만 뺌
    }
  }
  return out;
}

function envFingerprint(value: string | undefined): string | null {
  const v = value?.trim();
  if (!v) return null;
  return crypto.createHmac('sha256', v).update('fieldstack-env-key-check-v1').digest('hex').slice(0, 16);
}

/** 설정 파일 사본: DB 비밀번호(주소 안)를 지운다 */
function redactedConfig(paths: DataPaths): { data: Buffer | null; removed: string[] } {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(paths.configFile, 'utf-8')) as Record<string, unknown>;
  } catch {
    return { data: null, removed: [] };
  }
  const removed: string[] = [];
  const db = raw['db'] as Record<string, unknown> | undefined;
  if (db && typeof db['url'] === 'string') {
    try {
      const u = new URL(db['url']);
      if (u.password) {
        u.password = '';
        removed.push('db.url의 비밀번호');
      }
      db['url'] = u.toString();
    } catch {
      delete db['url'];
      removed.push('db.url');
    }
  }
  return { data: Buffer.from(JSON.stringify(raw, null, 2), 'utf8'), removed };
}

async function archiveSha256(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file) as AsyncIterable<Buffer>) hash.update(chunk);
  return hash.digest('hex');
}

/** 백업에 넣을 첨부의 예상 크기 (공간 확인용) */
function estimateBytes(info: DbInfo, local: { file: string }[], sqliteFile: number): number {
  let n = sqliteFile;
  for (const f of info.files) if (f.backend_id !== 'local') n += num(f.size_bytes);
  for (const l of local) {
    try {
      n += fs.statSync(l.file).size;
    } catch {
      // 사라짐
    }
  }
  for (const t of info.tables) n += t.rows * 512;
  return n;
}

export async function createBackup(ctx: BackupContext, trigger: BackupTrigger): Promise<BackupResult> {
  const now = ctx.now ?? (() => new Date());
  const started = now();
  const id = `${stamp(started)}-${crypto.randomBytes(2).toString('hex')}`;
  const name = `fieldstack-backup-${id}.tar.gz`;
  const finalFile = path.join(ctx.backupDir, name);
  const partial = `${finalFile}${PARTIAL_SUFFIX}`;
  // DB 사본은 데이터 폴더(로컬 디스크)에 만든다 — 백업 폴더가 NAS·네트워크 경로면 SQLite 잠금이 되지 않음
  const tmpDir = path.join(ctx.paths.root, `${TMP_PREFIX}${id}`);
  const warnings: string[] = [];

  try {
    fs.mkdirSync(ctx.backupDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw fsFailure(err, ctx.backupDir);
  }
  try {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw fsFailure(err, ctx.paths.root);
  }
  removeStalePartials(ctx.backupDir, started);
  removeStalePartials(ctx.paths.root, started);

  let writer: TarGzWriter | null = null;
  let snapshotDb: DbProvider | null = null;
  try {
    // 1. DB 스냅숏 + 같은 스냅숏에서 저장소 표·마이그레이션·행 수
    await ctx.onStep?.('db');
    let info: DbInfo;
    let serverVersion: string | null = null;
    let sqliteFile: string | null = null;
    let pgTables: Awaited<ReturnType<typeof dumpPostgres>>['tables'] = [];
    try {
      if (ctx.provider === 'sqlite') {
        sqliteFile = path.join(tmpDir, 'fieldstack.db');
        await snapshotSqlite(ctx.db, sqliteFile);
        const { SqliteProvider } = await import('@fieldstack/core');
        snapshotDb = new SqliteProvider({ connectionString: sqliteFile });
        await snapshotDb.connect();
        const integrity = await sqliteIntegrity(snapshotDb);
        if (integrity !== 'ok') throw new Error(`SQLite 사본 검사 실패: ${integrity}`);
        info = await collectDbInfo(snapshotDb);
        const v = await snapshotDb.query<{ v: string }>('SELECT sqlite_version() AS v');
        serverVersion = v[0]?.v ?? null;
        await snapshotDb.query('PRAGMA journal_mode = DELETE');
        await snapshotDb.disconnect();
        snapshotDb = null;
      } else {
        const dump = await dumpPostgres(ctx.db, (tx) => collectDbInfo(tx));
        info = dump.extra;
        serverVersion = dump.serverVersion;
        pgTables = dump.tables;
      }
    } catch (err) {
      if (err instanceof BackupError) throw err;
      if ((err as NodeJS.ErrnoException).code && ['ENOSPC', 'EACCES', 'EPERM', 'EROFS'].includes((err as NodeJS.ErrnoException).code!)) {
        throw fsFailure(err, tmpDir);
      }
      const msg = (err as Error).message ?? String(err);
      if (/SQLITE_FULL|database or disk is full/i.test(msg)) throw fsFailure(Object.assign(new Error(msg), { code: 'ENOSPC' }), tmpDir);
      if (/SQLITE_CANTOPEN|unable to open database/i.test(msg)) throw fsFailure(Object.assign(new Error(msg), { code: 'EACCES' }), tmpDir);
      throw new BackupError('BACKUP_DB_FAILED', `DB를 읽지 못했습니다: ${msg}`, 'DB 상태를 확인하세요 (관리자 → 상태). 이전 정상 백업은 그대로입니다.');
    }

    // 2. 공간 확인 (첨부를 다 넣을 만큼 있는지 — 디스크를 가득 채우지 않게)
    const local = walkLocal(ctx.paths.uploadsDir);
    const needed = estimateBytes(info, local, sqliteFile ? fs.statSync(sqliteFile).size : 0);
    const disk = diskOf(ctx.backupDir);
    if (disk && disk.availableBytes < needed + SPACE_MARGIN) {
      throw new BackupError(
        'BACKUP_NO_SPACE',
        `백업 폴더의 남은 공간이 모자랍니다 (남음 ${Math.round(disk.availableBytes / 1048576)}MB, 필요 약 ${Math.round((needed + SPACE_MARGIN) / 1048576)}MB)`,
        '공간을 비우거나 FIELDSTACK_BACKUP_DIR을 더 큰 디스크로 바꾸세요. 이전 정상 백업은 그대로입니다.',
      );
    }

    // 3. 묶음 쓰기
    await ctx.onStep?.('write');
    try {
      writer = TarGzWriter.open(partial);
    } catch (err) {
      throw fsFailure(err, partial);
    }
    const w = writer;
    const add = async (entry: string, data: Buffer) => {
      try {
        await w.add(entry, data);
      } catch (err) {
        throw fsFailure(err, partial);
      }
    };
    const header: BackupHeader = { format: BACKUP_FORMAT, formatVersion: BACKUP_FORMAT_VERSION, id, createdAt: started.toISOString() };
    await add(HEADER_ENTRY, Buffer.from(JSON.stringify(header, null, 2)));
    if (sqliteFile) {
      await add(SQLITE_ENTRY, await fs.promises.readFile(sqliteFile));
      await fs.promises.rm(sqliteFile, { force: true });
    } else {
      for (const t of pgTables) await add(`${PG_ENTRY_PREFIX}${t.name}.jsonl`, encodePgTable(t));
    }
    const config = redactedConfig(ctx.paths);
    if (config.data) await add(CONFIG_ENTRY, config.data);

    // 암호화 키 (기본은 넣지 않음)
    const keySource = ctx.secretBox.source;
    let keyIncluded = false;
    if (ctx.includeSecretKey) {
      if (keySource === 'file') {
        await add(SECRET_KEY_ENTRY, await fs.promises.readFile(ctx.secretBox.keyFile));
        keyIncluded = true;
      } else if (keySource === 'env') {
        warnings.push('암호화 키를 ENCRYPTION_KEY 환경변수로 정해서 백업에 넣지 못했습니다 — 그 값을 따로 보관하세요.');
      }
    }

    // 로그인 키 (jwt.key) — secret.key와 같은 규칙. 둘 다 환경변수로 정했으면 파일을 쓰지 않으니 넣지 않는다
    const jwtFromEnv = { access: envValue(ctx.env, 'JWT_SECRET'), refresh: envValue(ctx.env, 'JWT_REFRESH_SECRET') };
    const jwtFileUsed = jwtFromEnv.access === undefined || jwtFromEnv.refresh === undefined;
    const jwtStored = jwtFileUsed ? readJwtKeyFile(ctx.paths.jwtKeyFile) : null;
    if (ctx.includeSecretKey && jwtStored) await add(JWT_KEY_ENTRY, await fs.promises.readFile(ctx.paths.jwtKeyFile));
    const jwtNote = (name: string, fromEnv: string | undefined, fromFile: string | undefined, ifMissing: string): ManifestKeyNote => ({
      name: `${name} (또는 jwt.key)`,
      included: ctx.includeSecretKey && fromEnv === undefined && fromFile !== undefined,
      source: fromEnv !== undefined ? 'env' : fromFile !== undefined ? 'file' : 'none',
      fingerprint: envFingerprint(fromEnv ?? fromFile),
      ifMissing,
    });

    // 4. 첨부 파일 — 로컬 폴더 전체 + 표에 기록된 NAS·S3 파일
    await ctx.onStep?.('files');
    const files: ManifestFile[] = [];
    const missing: ManifestMissingFile[] = [];
    const localRows = new Map(info.files.filter((f) => f.backend_id === 'local').map((f) => [f.object_key, f]));
    const seenLocal = new Set<string>();
    for (const l of local) {
      let data: Buffer;
      try {
        data = await fs.promises.readFile(l.file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // 그사이 지워짐
        throw new BackupError('BACKUP_STORAGE_UNAVAILABLE', `로컬 저장소 파일을 읽지 못했습니다 (${l.key}): ${(err as Error).message}`, '데이터 폴더 권한을 확인하세요. 이전 정상 백업은 그대로입니다.');
      }
      const row = localRows.get(l.key);
      const entry = filesEntry('local', l.key);
      const e = await (async () => {
        try {
          return await w.add(entry, data);
        } catch (err) {
          throw fsFailure(err, partial);
        }
      })();
      if (row?.sha256 && row.sha256 !== e.sha256) warnings.push(`로컬 파일 ${l.key}의 내용이 기록(SHA-256)과 다릅니다 — 지금 내용을 넣었습니다.`);
      files.push({ ref: row?.ref ?? null, backendId: 'local', backendKind: 'local', key: l.key, size: e.size, sha256: e.sha256, entry, module: row?.module ?? null, kind: row?.kind ?? null });
      seenLocal.add(l.key);
    }
    for (const [key, row] of localRows) {
      if (!seenLocal.has(key)) missing.push({ ref: row.ref, backendId: 'local', key, reason: '로컬 저장소에 파일이 없습니다 (백업 전부터 없음)' });
    }
    const kindOf = new Map(info.backends.map((b) => [b.id, b]));
    for (const row of info.files.filter((f) => f.backend_id !== 'local')) {
      const backend = kindOf.get(row.backend_id);
      let data: Buffer;
      try {
        data = await ctx.storage.withBackend(row.backend_id, '백업 읽기', (d) => d.get(row.object_key));
      } catch (err) {
        if (err instanceof StorageNotFoundError) {
          missing.push({ ref: row.ref, backendId: row.backend_id, key: row.object_key, reason: '저장소에 파일이 없습니다 (백업 전부터 없음)' });
          continue;
        }
        if (err instanceof StorageUnavailableError) {
          throw new BackupError(
            'BACKUP_STORAGE_UNAVAILABLE',
            `저장소 "${backend?.name ?? row.backend_id}"에 연결하지 못해 첨부를 넣지 못했습니다: [${err.code}] ${err.message}`,
            '그 저장소(NAS 마운트·S3 주소·키)를 고친 뒤 다시 백업하세요. 첨부가 빠진 백업은 만들지 않습니다 — 이전 정상 백업은 그대로입니다.',
          );
        }
        throw err;
      }
      const entry = filesEntry(row.backend_id, row.object_key);
      let e;
      try {
        e = await w.add(entry, data);
      } catch (err) {
        throw fsFailure(err, partial);
      }
      if (row.sha256 && row.sha256 !== e.sha256) warnings.push(`저장소 "${backend?.name ?? row.backend_id}"의 파일 ${row.object_key} 내용이 기록(SHA-256)과 다릅니다 — 지금 내용을 넣었습니다.`);
      files.push({
        ref: row.ref,
        backendId: row.backend_id,
        backendKind: (backend?.kind as ManifestFile['backendKind']) ?? 'nas',
        key: row.object_key,
        size: e.size,
        sha256: e.sha256,
        entry,
        module: row.module,
        kind: row.kind,
      });
    }
    if (missing.length > 0) warnings.push(`기록은 있지만 저장소에 없는 첨부 ${missing.length}개는 넣지 못했습니다 (목록: manifest.missingFiles).`);

    // 5. 목록 (마지막 항목)
    await ctx.onStep?.('manifest');
    const keys: ManifestKeyNote[] = [
      {
        name: 'secret.key (또는 ENCRYPTION_KEY)',
        included: keyIncluded,
        source: keySource,
        fingerprint: ctx.secretBox.fingerprint(),
        ifMissing: '저장소(S3) 접근 키와 외부 API 키를 풀지 못합니다 — 복원 뒤 관리자 화면에서 다시 넣으면 됩니다. 첨부 파일·거래 등 다른 데이터에는 영향 없음.',
      },
      jwtNote('JWT_SECRET', jwtFromEnv.access, jwtStored?.access, '저절로 새로 만듭니다. 다시 로그인만 하면 됩니다 (비밀번호·데이터는 그대로).'),
      jwtNote('JWT_REFRESH_SECRET', jwtFromEnv.refresh, jwtStored?.refresh, '저절로 새로 만듭니다. 다시 로그인만 하면 됩니다.'),
      {
        name: 'DB 비밀번호 (DATABASE_URL·설정 파일)',
        included: false,
        source: ctx.provider === 'postgres' ? 'env/file' : 'none',
        fingerprint: null,
        ifMissing: 'PostgreSQL이면 복원할 환경의 DB 주소·비밀번호를 그 환경에서 정합니다 (백업 안 설정 파일에서는 비밀번호를 지움).',
      },
      {
        name: '터널 토큰 (tunnel.config.json)',
        included: false,
        source: fs.existsSync(ctx.paths.tunnelConfigFile) ? 'file' : 'none',
        fingerprint: null,
        ifMissing: 'Cloudflare 터널을 쓰면 복원 뒤 관리자 → 리버스 프록시에서 다시 넣으세요.',
      },
    ];
    const finishedAt = now().toISOString();
    const migrations = info.migrations.map((m) => {
      const file = migrationFilePath(m.module, m.filename, { coreDir: ctx.coreMigrationsDir, modulesDir: ctx.modulesDir });
      return { module: m.module, filename: m.filename, sha256: file ? fileSha256(file) : null };
    });
    const backendsSummary = info.backends.map((b) => {
      const its = files.filter((f) => f.backendId === b.id);
      let location = '';
      try {
        const cfg = JSON.parse(b.config) as { path?: string; endpoint?: string; bucket?: string; prefix?: string };
        location = b.kind === 's3' ? `${cfg.endpoint ?? ''} · 버킷 ${cfg.bucket ?? ''}${cfg.prefix ? ` · ${cfg.prefix}` : ''}` : b.kind === 'nas' ? (cfg.path ?? '') : '데이터 폴더/uploads';
      } catch {
        location = b.kind === 'local' ? '데이터 폴더/uploads' : '';
      }
      return { id: b.id, kind: b.kind as 'local' | 'nas' | 's3', name: b.name, location, files: its.length, bytes: its.reduce((n, f) => n + f.size, 0) };
    });
    if (!backendsSummary.some((b) => b.id === 'local')) {
      const its = files.filter((f) => f.backendId === 'local');
      backendsSummary.unshift({ id: 'local', kind: 'local', name: '로컬 (데이터 폴더)', location: '데이터 폴더/uploads', files: its.length, bytes: its.reduce((n, f) => n + f.size, 0) });
    }
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      id,
      createdAt: started.toISOString(),
      finishedAt,
      trigger,
      app: { version: readAppVersion(), release: readRelease(), node: process.version, platform: `${process.platform}-${process.arch}` },
      modules: readModules(ctx.modulesDir),
      db: {
        provider: ctx.provider,
        serverVersion,
        migrations,
        tables: info.tables,
        installId: info.installId,
        method: ctx.provider === 'sqlite' ? 'SQLite VACUUM INTO (실행 중 일관된 사본)' : 'PostgreSQL REPEATABLE READ 읽기 전용 트랜잭션, 표별 모든 열 ::text (pg_dump 쓰지 않음)',
      },
      config: { included: config.data !== null, removed: config.removed },
      storage: { backends: backendsSummary, rules: info.rules.map((r) => ({ scope: r.scope, backendId: r.backend_id })) },
      files,
      missingFiles: missing,
      totals: { files: files.length, fileBytes: files.reduce((n, f) => n + f.size, 0), tableRows: info.tables.reduce((n, t) => n + t.rows, 0) },
      keys,
      entries: w.writtenEntries.map((e) => ({ path: e.path, size: e.size, sha256: e.sha256 })),
      warnings,
    };
    await add(MANIFEST_ENTRY, Buffer.from(JSON.stringify(manifest, null, 2)));
    try {
      await w.finish();
    } catch (err) {
      throw fsFailure(err, partial);
    }
    writer = null;

    // 6. 완성: 이름 바꾸기 → 요약 파일
    await ctx.onStep?.('finalize');
    try {
      fs.renameSync(partial, finalFile);
    } catch (err) {
      throw fsFailure(err, finalFile);
    }
    const sizeBytes = fs.statSync(finalFile).size;
    const sidecar: BackupSidecar = {
      format: BACKUP_FORMAT,
      id,
      file: name,
      createdAt: manifest.createdAt,
      finishedAt,
      trigger,
      sizeBytes,
      archiveSha256: await archiveSha256(finalFile),
      appVersion: manifest.app.version,
      dbProvider: ctx.provider,
      files: manifest.totals.files,
      fileBytes: manifest.totals.fileBytes,
      tableRows: manifest.totals.tableRows,
      missingFiles: missing.length,
      warnings,
    };
    try {
      writeFileAtomic(`${finalFile}.json`, JSON.stringify(sidecar, null, 2), { mode: PRIVATE_FILE_MODE });
    } catch (err) {
      // 묶음은 완성됨 — 요약이 없으면 목록에서 "확인 필요"로 보이고 보관 정리에서 빠질 뿐
      warnings.push(`요약 파일을 쓰지 못했습니다: ${(err as Error).message}`);
    }
    return { file: finalFile, sidecar, manifest };
  } catch (err) {
    if (writer) await writer.abort();
    await fs.promises.rm(partial, { force: true }).catch(() => undefined);
    if (err instanceof BackupError) throw err;
    throw fsFailure(err, partial);
  } finally {
    if (snapshotDb) await snapshotDb.disconnect().catch(() => undefined);
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function historyFromResult(result: BackupResult, startedAt: string, pruned: string[]): HistoryEntry {
  return {
    id: result.sidecar.id,
    type: 'backup',
    trigger: result.sidecar.trigger,
    status: 'ok',
    startedAt,
    finishedAt: result.sidecar.finishedAt,
    file: result.sidecar.file,
    sizeBytes: result.sidecar.sizeBytes,
    files: result.sidecar.files,
    error: null,
    warnings: result.sidecar.warnings,
    pruned,
  };
}

export function historyFromError(err: unknown, trigger: BackupTrigger, startedAt: string): HistoryEntry {
  const e = err instanceof BackupError ? err : new BackupError('BACKUP_FAILED', (err as Error)?.message ?? String(err), '서버 로그를 확인하세요. 이전 정상 백업은 그대로입니다.');
  return {
    id: `failed-${startedAt}`,
    type: 'backup',
    trigger,
    status: 'failed',
    startedAt,
    finishedAt: new Date().toISOString(),
    file: null,
    sizeBytes: null,
    files: null,
    error: { code: e.code, message: e.message, hint: e.hint },
    warnings: [],
    pruned: [],
  };
}
