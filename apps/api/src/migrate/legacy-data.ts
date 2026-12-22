import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import {
  MIGRATION_MARKER_NAME,
  PRIVATE_FILE_MODE,
  resolveDataPaths,
  resolveSqlitePath,
  samePath,
  writeFileAtomic,
  type DataPaths,
} from '../config/data-paths';
import { maskSecret, parseConfigFile, type FileConfig } from '../config/settings';
import { isMissingTableError } from '../setup/db-errors';

// ── 예전 설치 → 새 데이터 폴더 이전 ─────────────────────────────
//
// 3단계 이전 버전은 영구 데이터를 프로그램 폴더 안에 두었다:
//   <프로그램 폴더>/installed.lock, <프로그램 폴더>/fieldstack.config.json
//   <실행 폴더>/tunnel.config.json, <실행 폴더>/data/ledger/receipts/*, <실행 폴더>/data/database.db
// (실행 폴더 = 예전 서버의 process.cwd(), 보통 <프로그램 폴더>/apps/api)
// 지금 버전은 예전 파일을 그 자리에서 읽기만 한다. 이 도구가 데이터 폴더로 옮긴다.
//
// 순서: 미리보기 → 백업 → 복사 → 확인(해시·개수) → 전환
//   - 원본은 지우거나 바꾸지 않는다 (예전 SQLite도 사본만 고친다).
//   - 새 위치에 같은 이름의 다른 파일이 있으면 덮어쓰지 않고 멈춘다 (충돌).
//   - 다시 실행하면 이미 옮긴 것은 건너뛴다 (같은 내용이면 "같음", 옮긴 SQLite는 기록으로 확인).
//   - 전환이 끝나기 전에 실패하면 이번에 만든 파일을 치우고 DB 키를 되돌려 전환 전 상태로 남긴다.
//   - 전환이 끝나면 데이터 폴더에 이전 기록(legacy-migration.json)을 남기고,
//     그 뒤로 앱은 예전 위치를 읽지 않는다.

export const OLD_RECEIPT_PREFIX = 'data/ledger/receipts/';
export const NEW_RECEIPT_PREFIX = 'uploads/ledger/receipts/';

export type FileKind = 'lock' | 'config' | 'tunnel-config' | 'sqlite' | 'sqlite-wal' | 'receipt';
/**
 * copy: 옮김 / same: 새 위치에 같은 내용이 이미 있음 / already-migrated: 지난번에 옮김(SQLite)
 * conflict: 새 위치에 다른 파일이 있음 — 멈춤 / skip: 옮기지 않음(이유는 note)
 */
export type FileAction = 'copy' | 'same' | 'already-migrated' | 'conflict' | 'skip';

export interface FileItem {
  kind: FileKind;
  from: string;
  to: string;
  size: number;
  sha256: string;
  action: FileAction;
  note?: string;
}

export interface KeyChange {
  id: string;
  from: string;
  to: string;
}

export interface KeyIssue {
  id: string;
  /** DB에 저장된 키 (경로 일부일 뿐 비밀값은 아님) */
  key: string;
  reason: 'outside' | 'missing-file';
}

export type DbLocation = 'postgres' | 'legacy-sqlite' | 'sqlite' | 'none';

export interface DbPlan {
  provider: 'postgres' | 'sqlite';
  /** 표시용 (비밀번호 가림) */
  label: string;
  location: DbLocation;
  /** 연결·읽기 실패 이유 (있으면 실제 실행 안 함) */
  error?: string;
  /** 가계부 표가 있는지 (없으면 고칠 키도 없음) */
  ledgerTable: boolean;
  /** 실제 연결 대상 — PostgreSQL 주소에 비밀번호가 있으므로 화면·파일에 내보내지 말 것 */
  target: DbTarget | null;
}

export interface MigrationPlan {
  dataRoot: string;
  legacy: { projectRoot: string; workDir: string };
  db: DbPlan;
  files: FileItem[];
  keyChanges: KeyChange[];
  keysAlreadyNew: number;
  keyIssues: KeyIssue[];
  notes: string[];
  /** 전에 이 데이터 폴더로 옮긴 기록이 있음 */
  previouslyMigratedAt: string | null;
}

export type DbTarget =
  | { provider: 'postgres'; url: string }
  | { provider: 'sqlite'; path: string };

export type OpenDb = (target: DbTarget) => Promise<DbProvider>;

export interface MigrationOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** 예전 installed.lock·fieldstack.config.json이 있는 폴더 (기본: 이 프로그램 폴더) */
  legacyProjectRoot?: string;
  /** 예전 서버의 실행 폴더 (기본: --from을 주면 <from>/apps/api, 아니면 cwd) */
  legacyWorkDir?: string;
  home?: string;
  openDb?: OpenDb;
}

export type MigrationStep = 'backup' | 'copy' | 'verify' | 'switch-db' | 'switch-files' | 'finish';

export interface ApplyOptions {
  openDb?: OpenDb;
  now?: () => Date;
  /** 테스트용: 이 단계를 시작할 때 실패시킨다 */
  onStep?: (step: MigrationStep) => void;
}

export interface MigrationResult {
  status: 'done' | 'nothing-to-do';
  backupDir: string | null;
  copied: number;
  copiedBytes: number;
  skippedSame: number;
  keysChanged: number;
  markerFile: string;
}

export class MigrationError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'CONFLICT'
      | 'DB_ERROR'
      | 'BUSY'
      | 'SOURCE_CHANGED'
      | 'VERIFY_FAILED'
      | 'FAILED',
    /** 실패했을 때 되돌린 것 */
    public readonly rolledBack: string[] = [],
  ) {
    super(message);
    this.name = 'MigrationError';
  }
}

// ── 이전 기록 (데이터 폴더/legacy-migration.json) ──────────────

export interface MigrationMarker {
  version: 1;
  migratedAt: string;
  legacy: { projectRoot: string; workDir: string };
  /** 옮긴 파일 (원본 해시) — SQLite는 사본의 키를 고쳤으므로 새 파일 내용이 원본과 다르다 */
  files: { kind: FileKind; from: string; to: string; sha256: string }[];
  keysChanged: number;
  backupDir: string | null;
}

export function readMarker(markerFile: string): MigrationMarker | null {
  try {
    const raw = JSON.parse(fs.readFileSync(markerFile, 'utf-8')) as Partial<MigrationMarker>;
    if (raw.version !== 1 || !Array.isArray(raw.files)) return null;
    return raw as MigrationMarker;
  } catch {
    return null;
  }
}

// ── 도움 함수 ─────────────────────────────────────────────────

export function sha256File(file: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function isRegularFile(p: string): boolean {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
}

/** 예전 영수증 키 → 파일 이름. 예전 영수증 폴더 바로 아래 파일이 아니면 null (밖을 가리키는 키). */
export function legacyReceiptName(key: string): string | null {
  const norm = key.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm.startsWith(OLD_RECEIPT_PREFIX)) return null;
  const name = norm.slice(OLD_RECEIPT_PREFIX.length);
  if (name === '' || name === '.' || name === '..') return null;
  // 하위 폴더·드라이브 문자·NUL·제어 문자는 받지 않는다
  if (/[/:]/.test(name) || [...name].some((ch) => ch.charCodeAt(0) < 0x20)) return null;
  return name;
}

export function isNewReceiptKey(key: string): boolean {
  return key.replace(/\\/g, '/').startsWith(NEW_RECEIPT_PREFIX);
}

async function defaultOpenDb(target: DbTarget): Promise<DbProvider> {
  const core = await import('@fieldstack/core');
  const db: DbProvider =
    target.provider === 'postgres'
      ? new core.PostgresProvider({ connectionString: target.url })
      : new core.SqliteProvider({ connectionString: target.path });
  await db.connect();
  return db;
}

function dbErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // 연결 문자열이 오류 문구에 섞여 나와도 비밀번호는 가린다
  return msg.replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/gi, '$1***@');
}

function resolveLegacyRoots(opts: MigrationOptions): { projectRoot?: string; legacyWorkDir?: string } {
  if (!opts.legacyProjectRoot) {
    return opts.legacyWorkDir ? { legacyWorkDir: opts.legacyWorkDir } : {};
  }
  const projectRoot = path.resolve(opts.cwd, opts.legacyProjectRoot);
  return {
    projectRoot,
    legacyWorkDir: opts.legacyWorkDir ?? path.join(projectRoot, 'apps', 'api'),
  };
}

function resolvePaths(opts: MigrationOptions): DataPaths {
  return resolveDataPaths({ env: opts.env, cwd: opts.cwd, home: opts.home, ...resolveLegacyRoots(opts) });
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  return v !== undefined && v.trim() !== '' ? v : undefined;
}

// ── 미리보기 (아무것도 쓰지 않음) ───────────────────────────────

function planSmallFile(kind: FileKind, from: string, to: string): FileItem | null {
  if (samePath(from, to) || !isRegularFile(from)) return null;
  const size = fs.statSync(from).size;
  const sha256 = sha256File(from);
  if (!fs.existsSync(to)) return { kind, from, to, size, sha256, action: 'copy' };
  if (isRegularFile(to) && sha256File(to) === sha256) return { kind, from, to, size, sha256, action: 'same' };
  return {
    kind,
    from,
    to,
    size,
    sha256,
    action: 'conflict',
    note: '새 데이터 폴더에 같은 이름의 다른 파일이 있습니다 (덮어쓰지 않음)',
  };
}

export async function planMigration(opts: MigrationOptions): Promise<MigrationPlan> {
  const paths = resolvePaths(opts);
  const { legacy } = paths;
  const openDb = opts.openDb ?? defaultOpenDb;
  const marker = readMarker(path.join(paths.root, MIGRATION_MARKER_NAME));
  const files: FileItem[] = [];
  const notes: string[] = [];

  // 1) 설치 표시·설정·터널 설정
  const lock = planSmallFile('lock', legacy.lockFile, paths.lockFile);
  if (lock) files.push(lock);
  const config = planSmallFile('config', legacy.configFile, paths.configFile);
  if (config) files.push(config);
  const tunnel = planSmallFile('tunnel-config', legacy.tunnelConfigFile, paths.tunnelConfigFile);
  if (tunnel) files.push(tunnel);

  // 이전한 뒤에 쓰일 설정 파일 (데이터 폴더 것이 있으면 그것, 없으면 옮겨 올 예전 것 — 그대로 복사하므로 내용이 같음)
  const effectiveConfigFile = fs.existsSync(paths.configFile)
    ? paths.configFile
    : isRegularFile(legacy.configFile)
      ? legacy.configFile
      : null;
  let fileConfig: FileConfig | null = null;
  if (effectiveConfigFile) {
    const parsed = parseConfigFile(effectiveConfigFile);
    fileConfig = parsed.config;
    if (parsed.error) notes.push(`설정 파일을 읽지 못했습니다(${parsed.error}). DB 설정은 환경변수만 봅니다.`);
  }
  const legacyConfig =
    isRegularFile(legacy.configFile) && !samePath(legacy.configFile, paths.configFile)
      ? parseConfigFile(legacy.configFile).config
      : null;

  // 2) DB 종류 (환경변수 > 설정 파일 > 기본 postgres — 앱과 같은 규칙)
  const providerRaw = envValue(opts.env, 'DB_PROVIDER') ?? fileConfig?.db?.provider ?? 'postgres';
  const provider: 'postgres' | 'sqlite' = providerRaw === 'sqlite' ? 'sqlite' : 'postgres';
  let dbTarget: DbTarget | null = null;
  const db: DbPlan = { provider, label: '', location: 'none', ledgerTable: false, target: null };

  // 예전 SQLite 후보: 설정의 상대 경로(예전 실행 폴더 기준) → 예전 기본 파일
  const sqliteRaw = envValue(opts.env, 'SQLITE_PATH') ?? fileConfig?.db?.sqlitePath?.trim() ?? undefined;
  const legacySqliteCandidates: string[] = [];
  for (const raw of [sqliteRaw, legacyConfig?.db?.sqlitePath?.trim()]) {
    if (!raw || raw === ':memory:') continue;
    legacySqliteCandidates.push(path.isAbsolute(raw) ? raw : path.resolve(legacy.workDir, raw));
  }
  legacySqliteCandidates.push(legacy.sqliteFile);

  if (provider === 'sqlite') {
    if (sqliteRaw === ':memory:') {
      db.label = 'sqlite (:memory:)';
      notes.push('SQLite가 메모리 DB(:memory:)로 설정돼 있어 옮길 DB 파일이 없습니다.');
    } else {
      const target = resolveSqlitePath(sqliteRaw, paths, { allowLegacy: false }).path;
      const source = legacySqliteCandidates.find((c) => isRegularFile(c) && !samePath(c, target)) ?? null;
      db.label = `sqlite (${target})`;
      if (source) {
        const size = fs.statSync(source).size;
        const sha256 = sha256File(source);
        const base: Omit<FileItem, 'action'> = { kind: 'sqlite', from: source, to: target, size, sha256 };
        if (!fs.existsSync(target)) {
          files.push({ ...base, action: 'copy' });
          const wal = `${source}-wal`;
          if (isRegularFile(wal)) {
            files.push({
              kind: 'sqlite-wal',
              from: wal,
              to: `${target}-wal`,
              size: fs.statSync(wal).size,
              sha256: sha256File(wal),
              action: 'copy',
              note: '아직 DB 파일에 합쳐지지 않은 기록 — 사본을 열어 합친 뒤 DB 파일 하나로 넣음',
            });
          }
          db.location = 'legacy-sqlite';
          dbTarget = { provider: 'sqlite', path: source };
        } else {
          const done = marker?.files.find((f) => f.kind === 'sqlite' && samePath(f.to, target) && samePath(f.from, source));
          if (done && done.sha256 === sha256) {
            files.push({ ...base, action: 'already-migrated', note: `${marker?.migratedAt}에 옮김` });
          } else if (done) {
            files.push({
              ...base,
              action: 'conflict',
              note: '옮긴 뒤에 예전 DB 파일이 바뀌었습니다 (예전 버전을 다시 실행했나요?). 새 DB를 덮어쓰지 않습니다.',
            });
          } else {
            files.push({
              ...base,
              action: 'conflict',
              note: '새 데이터 폴더에 이미 DB 파일이 있습니다 (덮어쓰지 않음). 예전 DB를 쓰려면 새 DB를 백업해서 치운 뒤 다시 실행하세요.',
            });
          }
          db.location = 'sqlite';
          dbTarget = { provider: 'sqlite', path: target };
        }
      } else if (fs.existsSync(target)) {
        db.location = 'sqlite';
        dbTarget = { provider: 'sqlite', path: target };
      } else {
        notes.push('SQLite DB 파일이 아직 없습니다 (설치 전). DB 영수증 키는 고칠 것이 없습니다.');
      }
    }
  } else {
    const url = envValue(opts.env, 'DATABASE_URL') ?? (fileConfig?.db?.url?.trim() || undefined);
    const oldSqlite = legacySqliteCandidates.find((c) => isRegularFile(c));
    if (oldSqlite) {
      notes.push(
        `예전 위치에 SQLite 파일(${oldSqlite})이 있지만 지금 DB 설정은 PostgreSQL이라 옮기지 않습니다 (SQLite↔PostgreSQL 데이터 옮기는 도구는 없음). 원본은 그대로 둡니다.`,
      );
    }
    if (url) {
      db.label = `postgres (${maskSecret(url)})`;
      db.location = 'postgres';
      dbTarget = { provider: 'postgres', url };
    } else {
      db.label = 'postgres (주소 없음)';
      notes.push('PostgreSQL 주소(DATABASE_URL 또는 설정 파일 db.url)가 없어 DB 영수증 키를 확인하지 못했습니다.');
    }
  }

  db.target = dbTarget;

  // 3) DB의 영수증 키 읽기 (읽기만)
  const keyChanges: KeyChange[] = [];
  const keyIssues: KeyIssue[] = [];
  let keysAlreadyNew = 0;
  const referenced = new Set<string>();
  if (dbTarget) {
    let conn: DbProvider | null = null;
    // SQLite는 읽기 전용으로 열어도 파일 옆에 -wal·-shm을 만들 수 있으므로, 임시 사본을 열어 읽는다
    let snapshotDir: string | null = null;
    try {
      let readTarget = dbTarget;
      if (dbTarget.provider === 'sqlite') {
        snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldstack-migrate-preview-'));
        const copy = path.join(snapshotDir, 'preview.db');
        fs.copyFileSync(dbTarget.path, copy);
        if (isRegularFile(`${dbTarget.path}-wal`)) fs.copyFileSync(`${dbTarget.path}-wal`, `${copy}-wal`);
        readTarget = { provider: 'sqlite', path: copy };
      }
      conn = await openDb(readTarget);
      const rows = await conn.query<{ id: unknown; receipt_path: unknown }>(
        'SELECT id, receipt_path FROM ledger_entries WHERE receipt_path IS NOT NULL',
      );
      db.ledgerTable = true;
      for (const row of rows) {
        const id = String(row.id);
        const key = String(row.receipt_path);
        if (isNewReceiptKey(key)) {
          keysAlreadyNew++;
          continue;
        }
        const name = legacyReceiptName(key);
        if (!name) {
          keyIssues.push({ id, key, reason: 'outside' });
          continue;
        }
        if (!isRegularFile(path.join(legacy.receiptsDir, name))) {
          keyIssues.push({ id, key, reason: 'missing-file' });
          continue;
        }
        referenced.add(name);
        keyChanges.push({ id, from: key, to: `${NEW_RECEIPT_PREFIX}${name}` });
      }
    } catch (err) {
      if (isMissingTableError(err)) {
        db.ledgerTable = false;
      } else {
        db.error = dbErrorMessage(err);
      }
    } finally {
      await conn?.disconnect().catch(() => undefined);
      if (snapshotDir) fs.rmSync(snapshotDir, { recursive: true, force: true });
    }
  }

  // 4) 영수증 파일 (예전 폴더 바로 아래 파일만, 링크는 따라가지 않음)
  const newReceiptsDir = path.join(paths.uploadsDir, 'ledger', 'receipts');
  if (!samePath(legacy.receiptsDir, newReceiptsDir) && fs.existsSync(legacy.receiptsDir)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(legacy.receiptsDir, { withFileTypes: true });
    } catch (err) {
      notes.push(`예전 영수증 폴더를 읽지 못했습니다: ${(err as Error).message}`);
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const from = path.join(legacy.receiptsDir, e.name);
      const to = path.join(newReceiptsDir, e.name);
      if (!e.isFile()) {
        files.push({ kind: 'receipt', from, to, size: 0, sha256: '', action: 'skip', note: '파일이 아님(폴더·링크) — 옮기지 않음' });
        continue;
      }
      const size = fs.statSync(from).size;
      const sha256 = sha256File(from);
      const base = { kind: 'receipt' as const, from, to, size, sha256 };
      if (!fs.existsSync(to)) {
        files.push({ ...base, action: 'copy', ...(referenced.has(e.name) ? {} : { note: 'DB에서 쓰지 않는 파일 (그래도 옮김)' }) });
      } else if (isRegularFile(to) && sha256File(to) === sha256) {
        files.push({ ...base, action: 'same' });
      } else if (referenced.has(e.name)) {
        files.push({ ...base, action: 'conflict', note: '새 영수증 폴더에 같은 이름의 다른 파일이 있습니다 (덮어쓰지 않음)' });
      } else {
        files.push({
          ...base,
          action: 'skip',
          note: 'DB에서 쓰지 않는 예전 파일인데 새 폴더에 같은 이름의 다른 파일이 있음 — 옮기지 않음(원본은 예전 위치에 남음)',
        });
      }
    }
  }

  return {
    dataRoot: paths.root,
    legacy: { projectRoot: legacy.projectRoot, workDir: legacy.workDir },
    db,
    files,
    keyChanges,
    keysAlreadyNew,
    keyIssues,
    notes,
    previouslyMigratedAt: marker?.migratedAt ?? null,
  };
}

export function planSummary(plan: MigrationPlan): {
  toCopy: FileItem[];
  copyBytes: number;
  conflicts: FileItem[];
  nothingToDo: boolean;
} {
  const toCopy = plan.files.filter((f) => f.action === 'copy');
  const conflicts = plan.files.filter((f) => f.action === 'conflict');
  return {
    toCopy,
    copyBytes: toCopy.reduce((n, f) => n + f.size, 0),
    conflicts,
    nothingToDo: toCopy.length === 0 && plan.keyChanges.length === 0 && conflicts.length === 0,
  };
}

// ── 실제 실행 ────────────────────────────────────────────────

function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/** 사본의 권한: 원본 권한(예: Windows 폴더를 붙이면 0777)을 따르지 않고 앱이 새로 만들 때와 같게 */
const COPY_FILE_MODE = 0o644;

function copyFileAtomic(from: string, to: string, mode: number = COPY_FILE_MODE): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = path.join(path.dirname(to), `.${path.basename(to)}.migrating-${process.pid}`);
  fs.copyFileSync(from, tmp);
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, to);
}

async function tableCounts(db: DbProvider): Promise<Record<string, number>> {
  const tables = await db.query<{ name: unknown }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  const out: Record<string, number> = {};
  for (const t of tables) {
    const name = String(t.name);
    const rows = await db.query<{ n: unknown }>(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`);
    out[name] = Number(rows[0]?.n ?? 0);
  }
  return out;
}

async function updateKeys(db: DbProvider, changes: KeyChange[], direction: 'forward' | 'back'): Promise<void> {
  await db.transaction(async (tx) => {
    for (const c of changes) {
      const [to, from] = direction === 'forward' ? [c.to, c.from] : [c.from, c.to];
      const rows = await tx.query<{ id: unknown }>(
        'UPDATE ledger_entries SET receipt_path = $1 WHERE id = $2 AND receipt_path = $3 RETURNING id',
        [to, c.id, from],
      );
      if (rows.length !== 1) {
        throw new MigrationError(
          `가계부 항목 ${c.id}의 영수증 키가 미리보기 뒤에 바뀌었습니다 (서버가 돌고 있나요?).`,
          'SOURCE_CHANGED',
        );
      }
    }
  });
}

/**
 * 미리보기 결과대로 옮긴다. 충돌이 있거나 DB를 읽지 못했으면 아무것도 하지 않고 멈춘다.
 * 서버(예전 버전·새 버전 모두)가 이 데이터를 쓰고 있지 않을 때 실행해야 한다.
 */
export async function applyMigration(plan: MigrationPlan, opts: ApplyOptions = {}): Promise<MigrationResult> {
  const summary = planSummary(plan);
  const markerFile = path.join(plan.dataRoot, MIGRATION_MARKER_NAME);
  if (summary.conflicts.length > 0) {
    throw new MigrationError(
      `충돌 ${summary.conflicts.length}개가 있어 아무것도 바꾸지 않았습니다: ${summary.conflicts.map((c) => c.to).join(', ')}`,
      'CONFLICT',
    );
  }
  if (plan.db.error) {
    throw new MigrationError(`DB를 읽지 못해 아무것도 바꾸지 않았습니다: ${plan.db.error}`, 'DB_ERROR');
  }
  const skippedSame = plan.files.filter((f) => f.action === 'same' || f.action === 'already-migrated').length;
  if (summary.nothingToDo) {
    return { status: 'nothing-to-do', backupDir: null, copied: 0, copiedBytes: 0, skippedSame, keysChanged: 0, markerFile };
  }

  const openDb = opts.openDb ?? defaultOpenDb;
  const now = (opts.now ?? (() => new Date()))();
  const step = (s: MigrationStep) => opts.onStep?.(s);

  fs.mkdirSync(plan.dataRoot, { recursive: true });
  const busyFile = path.join(plan.dataRoot, '.migrate-data.lock');
  try {
    fs.writeFileSync(busyFile, JSON.stringify({ pid: process.pid, startedAt: now.toISOString() }), { flag: 'wx' });
  } catch {
    throw new MigrationError(
      `다른 이전 작업이 진행 중이거나 지난번에 비정상 종료됐습니다. 돌고 있는 작업이 없으면 ${busyFile}을 지우고 다시 실행하세요.`,
      'BUSY',
    );
  }

  const runId = `migrate-data-${stamp(now)}`;
  const backupDir = path.join(plan.dataRoot, 'backups', runId);
  const stagingDir = path.join(plan.dataRoot, '.migrate-staging', runId);
  const created: string[] = []; // 이번에 새로 만든 파일 (실패하면 지움)
  let liveKeysChanged = false;
  let liveDb: DbProvider | null = null;
  const sqliteItem = plan.files.find((f) => f.kind === 'sqlite' && f.action === 'copy');
  const walItem = plan.files.find((f) => f.kind === 'sqlite-wal' && f.action === 'copy');
  const staged = new Map<FileItem, string>(); // 옮길 파일 → 사본 위치

  const writeResult = (status: string, extra: Record<string, unknown>) => {
    try {
      writeFileAtomic(path.join(backupDir, 'result.json'), JSON.stringify({ status, at: new Date().toISOString(), ...extra }, null, 2));
    } catch {
      // 결과 기록 실패는 무시
    }
  };

  try {
    // 1) 백업: 계획·원본 해시, 고칠 DB 키의 지금 값, 예전 SQLite 원본 사본
    step('backup');
    fs.mkdirSync(backupDir, { recursive: true });
    writeFileAtomic(
      path.join(backupDir, 'plan.json'),
      JSON.stringify(
        {
          dataRoot: plan.dataRoot,
          legacy: plan.legacy,
          db: { provider: plan.db.provider, label: plan.db.label, location: plan.db.location },
          files: plan.files.map(({ kind, from, to, size, sha256, action, note }) => ({ kind, from, to, size, sha256, action, note })),
          keyIssues: plan.keyIssues,
          notes: plan.notes,
        },
        null,
        2,
      ),
    );
    writeFileAtomic(path.join(backupDir, 'receipt-keys.json'), JSON.stringify(plan.keyChanges, null, 2));
    if (sqliteItem) {
      const dir = path.join(backupDir, 'sqlite');
      copyFileAtomic(sqliteItem.from, path.join(dir, path.basename(sqliteItem.from)));
      if (walItem) copyFileAtomic(walItem.from, path.join(dir, path.basename(walItem.from)));
    }

    // 2) 복사: 영수증은 새 폴더로 바로(아직 DB가 가리키지 않으므로 앱 동작은 그대로),
    //    설치 표시·설정·터널·SQLite는 사본 폴더에 두었다가 전환 때 넣는다
    step('copy');
    for (const item of summary.toCopy) {
      if (item.kind === 'receipt') {
        if (fs.existsSync(item.to)) throw new MigrationError(`복사하려는 위치에 파일이 생겼습니다: ${item.to}`, 'SOURCE_CHANGED');
        copyFileAtomic(item.from, item.to);
        created.push(item.to);
      } else {
        const dest = path.join(stagingDir, item.kind === 'sqlite' || item.kind === 'sqlite-wal' ? 'db' : '', path.basename(item.to));
        copyFileAtomic(item.from, dest, item.kind === 'config' || item.kind === 'tunnel-config' ? PRIVATE_FILE_MODE : COPY_FILE_MODE);
        staged.set(item, dest);
      }
    }

    // 3) 확인: 원본이 그대로인지, 사본 내용이 원본과 같은지(해시), 개수가 맞는지
    step('verify');
    let verified = 0;
    for (const item of summary.toCopy) {
      if (sha256File(item.from) !== item.sha256) {
        throw new MigrationError(`미리보기 뒤에 원본이 바뀌었습니다 (서버가 돌고 있나요?): ${item.from}`, 'SOURCE_CHANGED');
      }
      const copy = item.kind === 'receipt' ? item.to : staged.get(item);
      if (!copy || sha256File(copy) !== item.sha256) {
        throw new MigrationError(`사본의 내용이 원본과 다릅니다: ${item.from}`, 'VERIFY_FAILED');
      }
      verified++;
    }
    if (verified !== summary.toCopy.length) {
      throw new MigrationError(`확인한 파일 수(${verified})가 계획(${summary.toCopy.length})과 다릅니다.`, 'VERIFY_FAILED');
    }

    // 4) 전환 ① DB의 영수증 키: 예전 SQLite면 사본을, 아니면 지금 DB를 한 트랜잭션으로 고친다
    step('switch-db');
    if (sqliteItem) {
      const stagedDb = staged.get(sqliteItem);
      if (!stagedDb) throw new MigrationError('SQLite 사본이 없습니다.', 'FAILED');
      const backupDb = path.join(backupDir, 'sqlite', path.basename(sqliteItem.from));
      const before = await openDb({ provider: 'sqlite', path: backupDb });
      let beforeCounts: Record<string, number>;
      try {
        beforeCounts = await tableCounts(before);
      } finally {
        await before.disconnect();
      }
      const copyDb = await openDb({ provider: 'sqlite', path: stagedDb });
      try {
        const check = await copyDb.query<{ integrity_check: unknown }>(
          'SELECT integrity_check FROM pragma_integrity_check()',
        );
        if (String(check[0]?.integrity_check) !== 'ok') {
          throw new MigrationError('SQLite 사본의 무결성 검사가 실패했습니다.', 'VERIFY_FAILED');
        }
        if (plan.keyChanges.length > 0) await updateKeys(copyDb, plan.keyChanges, 'forward');
        const afterCounts = await tableCounts(copyDb);
        if (JSON.stringify(afterCounts) !== JSON.stringify(beforeCounts)) {
          throw new MigrationError('SQLite 사본의 표별 행 수가 원본과 다릅니다.', 'VERIFY_FAILED');
        }
      } finally {
        await copyDb.disconnect();
      }
      // 사본을 닫으면 기록(-wal)이 DB 파일에 합쳐진다. 남은 보조 파일은 치운다.
      for (const suffix of ['-wal', '-shm']) fs.rmSync(`${stagedDb}${suffix}`, { force: true });
    } else if (plan.keyChanges.length > 0) {
      const t = plan.db.target;
      if (!t || (plan.db.location !== 'postgres' && plan.db.location !== 'sqlite')) {
        throw new MigrationError('고칠 DB를 찾지 못했습니다.', 'DB_ERROR');
      }
      liveDb = await openDb(t);
      await updateKeys(liveDb, plan.keyChanges, 'forward');
      liveKeysChanged = true;
      const rows = await liveDb.query<{ id: unknown; receipt_path: unknown }>(
        'SELECT id, receipt_path FROM ledger_entries WHERE receipt_path IS NOT NULL',
      );
      const now2 = new Map(rows.map((r) => [String(r.id), String(r.receipt_path)]));
      const wrong = plan.keyChanges.filter((c) => now2.get(c.id) !== c.to);
      if (wrong.length > 0) throw new MigrationError(`영수증 키 ${wrong.length}개가 바뀌지 않았습니다.`, 'VERIFY_FAILED');
    }

    // 5) 전환 ② 사본을 제자리에 넣는다 — 설치 표시를 마지막에 (넣는 동안에도 앱이 읽는 내용은 원본과 같음)
    step('switch-files');
    const order: FileKind[] = ['sqlite', 'tunnel-config', 'config', 'lock'];
    for (const kind of order) {
      for (const [item, src] of staged) {
        if (item.kind !== kind) continue;
        if (fs.existsSync(item.to)) throw new MigrationError(`넣으려는 위치에 파일이 생겼습니다: ${item.to}`, 'SOURCE_CHANGED');
        fs.mkdirSync(path.dirname(item.to), { recursive: true });
        fs.renameSync(src, item.to);
        created.push(item.to);
      }
    }

    // 6) 이전 기록 — 이게 생기면 앱은 예전 위치를 더 읽지 않는다
    step('finish');
    const previous = readMarker(markerFile);
    const doneFiles = plan.files
      .filter((f) => (f.action === 'copy' || f.action === 'same' || f.action === 'already-migrated') && f.kind !== 'sqlite-wal')
      .map(({ kind, from, to, sha256 }) => ({ kind, from, to, sha256 }));
    const merged = [
      ...(previous?.files ?? []).filter((p) => !doneFiles.some((d) => samePath(d.to, p.to))),
      ...doneFiles,
    ];
    const marker: MigrationMarker = {
      version: 1,
      migratedAt: now.toISOString(),
      legacy: plan.legacy,
      files: merged,
      keysChanged: (previous?.keysChanged ?? 0) + plan.keyChanges.length,
      backupDir,
    };
    writeFileAtomic(markerFile, JSON.stringify(marker, null, 2));
    created.push(markerFile);

    fs.rmSync(stagingDir, { recursive: true, force: true });
    removeEmptyDir(path.dirname(stagingDir));
    writeResult('done', { copied: summary.toCopy.length, keysChanged: plan.keyChanges.length });
    return {
      status: 'done',
      backupDir,
      copied: summary.toCopy.length,
      copiedBytes: summary.copyBytes,
      skippedSame,
      keysChanged: plan.keyChanges.length,
      markerFile,
    };
  } catch (err) {
    // 전환 전 상태로 되돌린다: 이번에 만든 파일을 지우고(원본·예전 파일은 그대로), 고친 DB 키를 되돌린다
    const rolledBack: string[] = [];
    if (liveKeysChanged && liveDb) {
      try {
        await updateKeys(liveDb, plan.keyChanges, 'back');
        rolledBack.push(`DB 영수증 키 ${plan.keyChanges.length}개를 원래 값으로 되돌림`);
      } catch (undoErr) {
        rolledBack.push(
          `DB 영수증 키를 되돌리지 못함(${dbErrorMessage(undoErr)}) — ${path.join(backupDir, 'receipt-keys.json')}의 from 값으로 되돌려야 함`,
        );
      }
    }
    for (const file of created.reverse()) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // 지우지 못한 파일은 아래 목록으로 알린다
        rolledBack.push(`지우지 못함: ${file}`);
      }
    }
    if (created.length > 0) rolledBack.push(`이번에 만든 파일 ${created.length}개를 지움`);
    fs.rmSync(stagingDir, { recursive: true, force: true });
    removeEmptyDir(path.dirname(stagingDir));
    const message = err instanceof Error ? err.message : String(err);
    writeResult('failed', { error: message, rolledBack });
    if (err instanceof MigrationError) throw new MigrationError(err.message, err.code, rolledBack);
    throw new MigrationError(message, 'FAILED', rolledBack);
  } finally {
    await liveDb?.disconnect().catch(() => undefined);
    fs.rmSync(busyFile, { force: true });
  }
}

function removeEmptyDir(dir: string): void {
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    // 없거나 비어 있지 않으면 둔다
  }
}
