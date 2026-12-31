import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { PRIVATE_FILE_MODE, writeFileAtomic, type DataPaths } from '../config/data-paths';
import { envValue } from '../config/env-names';
import { parseJwtKeyFile } from '../config/jwt-secrets';
import { SecretBox } from '../integrations/secret-box';
import { StorageNotFoundError, StorageUnavailableError, type StorageDriver } from '../storage/drivers';
import { buildDriver, type BackendRowLike } from '../storage/service';
import { diskOf } from '../system-status';
import { compareVersions, readAppVersion } from '../version';
import {
  countRows,
  decodePgTable,
  listTables,
  fileSha256,
  migrationFilePath,
  restorePostgres,
  sqliteIntegrity,
  type MigrationDirs,
  type PgTableDump,
} from './db-dump';
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  CONFIG_ENTRY,
  HEADER_ENTRY,
  JWT_KEY_ENTRY,
  MANIFEST_ENTRY,
  PG_ENTRY_PREFIX,
  SECRET_KEY_ENTRY,
  SQLITE_ENTRY,
  type BackupHeader,
  type BackupManifest,
  type ManifestFile,
} from './manifest';
import { readTarGz, sha256, TarFormatError } from './tar';

// ── 복원 (단계 12) ─────────────────────────────────────────────
//
// 순서: 미리보기(묶음 전체를 읽어 SHA-256 확인 + 새 환경과 맞는지 확인, 아무것도 바꾸지 않음)
//    → (기존 데이터가 있으면) 복원 전 자동 백업 — 부르는 쪽(CLI·관리 화면)이 함
//    → 첨부 파일 쓰기(없는 것만 더함 — 이미 있는 다른 내용은 덮어쓰지 않고 미리보기에서 멈춤)
//    → DB 바꾸기(SQLite: 검사한 사본으로 이름 바꾸기, 원래 파일은 .before-restore-<시각>으로 남김 /
//                PostgreSQL: 한 트랜잭션 — 실패하면 ROLLBACK)
//    → 설정·설치 표시. DB를 바꾸기 전에 실패하면 이번에 쓴 첨부만 지우고 기존 데이터는 그대로다.
// 저장소: 백업 안 NAS 경로·S3 주소가 새 환경에서 닿으면 원래 저장소로, 닿지 않으면(또는 고르면) 로컬로 되살린다.
//   로컬로 되살린 파일은 DB 기록(storage_files)·규칙을 'local'로 바꾼다 (저장소 설정은 남겨 두어 나중에 고칠 수 있음).

/** 미리보기의 버전 줄에 붙이는 설명. 알려 주기만 한다 — 복원할 수 있는지는 마이그레이션으로 정한다. */
export function versionNote(backup: string, program: string): string {
  const order = compareVersions(backup, program);
  if (order === null) return ' (버전을 비교하지 못했습니다)';
  if (order === 0) return ' (같은 버전)';
  return order < 0 ? ' (백업이 더 예전 버전)' : ' (백업이 더 새 버전)';
}

export type AttachmentMode = 'auto' | 'original' | 'local';

export interface RestoreTarget {
  paths: DataPaths;
  provider: 'sqlite' | 'postgres';
  /** DB 종류를 어디서 정했는지 — 'default'이고 설치 전이면 백업의 DB 종류를 따른다 */
  providerSource: 'env' | 'file' | 'default';
  sqlitePath: string;
  databaseUrlSet: boolean;
  env: NodeJS.ProcessEnv;
  dirs: MigrationDirs;
  installed: boolean;
  /** 대상 DB 연결 (PostgreSQL, 또는 이미 있는 SQLite 파일을 볼 때). 부르는 쪽이 닫는다. */
  connect(provider: 'sqlite' | 'postgres', sqlitePath: string): Promise<DbProvider>;
  /** 드라이버 시간 제한 (시험에서 짧게) */
  timeoutMs?: number;
}

export interface RestoreCheck {
  level: 'ok' | 'info' | 'warn' | 'block';
  title: string;
  detail?: string;
}

export interface BackendPlan {
  id: string;
  kind: 'local' | 'nas' | 's3';
  name: string;
  location: string;
  files: number;
  bytes: number;
  /** 어디로 되살리나 */
  restoreTo: 'original' | 'local';
  reachable: boolean;
  reason: string | null;
  write: number;
  same: number;
  conflict: number;
}

export interface RestorePlan {
  file: string;
  archiveSha256: string;
  manifestSha256: string;
  /** 묶음 끝의 목록을 읽지 못하면 null (그때는 언제나 blocked) */
  manifest: BackupManifest | null;
  checks: RestoreCheck[];
  blocked: boolean;
  provider: 'sqlite' | 'postgres';
  adoptProvider: boolean;
  target: {
    dataDir: string;
    db: string;
    installed: boolean;
    existingUsers: number | null;
    existingTables: number | null;
  };
  backends: BackendPlan[];
  /** 파일마다 할 일 (묶음 안 위치 → 쓰기·같음·충돌) */
  actions: Record<string, 'write' | 'same' | 'conflict'>;
  pendingMigrations: number;
  keyIncluded: boolean;
  keyMatches: boolean | null;
  needsPreBackup: boolean;
  options: { attachments: AttachmentMode };
}

export class RestoreError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly hint: string,
    public readonly rolledBack: string[] = [],
  ) {
    super(message);
    this.name = 'RestoreError';
  }
}

// ── 묶음 읽기 ─────────────────────────────────────────────────

export interface ArchiveInspection {
  header: BackupHeader | null;
  manifest: BackupManifest | null;
  manifestSha256: string | null;
  problems: string[];
  warnings: string[];
  /** keep로 고른 항목 내용 */
  kept: Map<string, Buffer>;
}

async function fileHash(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file) as AsyncIterable<Buffer>) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * 묶음 전체를 읽으며 항목마다 SHA-256을 세고, 끝의 manifest와 맞춰 본다 (아무것도 쓰지 않음, extractTo 제외).
 */
export async function inspectArchive(
  file: string,
  opts: { keep?: (entry: string) => boolean; extractSqliteTo?: string } = {},
): Promise<ArchiveInspection> {
  const seen = new Map<string, { size: number; sha256: string }>();
  const kept = new Map<string, Buffer>();
  let header: BackupHeader | null = null;
  let manifest: BackupManifest | null = null;
  let manifestSha256: string | null = null;
  const problems: string[] = [];
  const warnings: string[] = [];
  try {
    await readTarGz(file, async ({ path: entry, data }) => {
      if (entry === MANIFEST_ENTRY) {
        manifestSha256 = sha256(data);
        try {
          manifest = JSON.parse(data.toString('utf8')) as BackupManifest;
        } catch {
          problems.push('manifest.json을 읽지 못했습니다');
        }
        return;
      }
      if (seen.has(entry)) problems.push(`같은 항목이 두 번 들어 있습니다: ${entry}`);
      seen.set(entry, { size: data.length, sha256: sha256(data) });
      if (entry === HEADER_ENTRY) {
        try {
          header = JSON.parse(data.toString('utf8')) as BackupHeader;
        } catch {
          problems.push('묶음 머리(fieldstack-backup.json)를 읽지 못했습니다');
        }
      }
      if (entry === SQLITE_ENTRY && opts.extractSqliteTo) {
        await fs.promises.mkdir(path.dirname(opts.extractSqliteTo), { recursive: true });
        await fs.promises.writeFile(opts.extractSqliteTo, data, { mode: PRIVATE_FILE_MODE });
      }
      if (opts.keep?.(entry)) kept.set(entry, data);
    });
  } catch (err) {
    problems.push(err instanceof TarFormatError ? err.message : `백업 파일을 읽지 못했습니다: ${(err as Error).message}`);
    return { header, manifest, manifestSha256, problems, warnings, kept };
  }
  const h = header as BackupHeader | null;
  const m = manifest as BackupManifest | null;
  if (!h || h.format !== BACKUP_FORMAT) problems.push('Fieldstack 백업 파일이 아닙니다 (묶음 머리가 없음)');
  if (!m) {
    problems.push('목록(manifest.json)이 없습니다 — 백업이 끝나기 전에 끊긴 파일일 수 있습니다');
    return { header: h, manifest: null, manifestSha256, problems, warnings, kept };
  }
  if (m.format !== BACKUP_FORMAT) problems.push('목록 형식이 Fieldstack 백업이 아닙니다');
  if (typeof m.formatVersion !== 'number' || m.formatVersion > BACKUP_FORMAT_VERSION) {
    problems.push(`이 프로그램보다 새 백업 형식입니다 (형식 ${String(m.formatVersion)}) — 프로그램을 먼저 업데이트하세요`);
  }
  if (h && h.id !== m.id) problems.push('묶음 머리와 목록의 백업 ID가 다릅니다');
  let bad = 0;
  for (const e of m.entries ?? []) {
    const got = seen.get(e.path);
    if (!got) {
      problems.push(`빠진 항목: ${e.path}`);
      bad += 1;
    } else if (got.sha256 !== e.sha256 || got.size !== e.size) {
      problems.push(`내용이 다른 항목(SHA-256 불일치): ${e.path}`);
      bad += 1;
    }
    if (bad >= 20) {
      problems.push('…문제가 많아 나머지는 생략합니다');
      break;
    }
  }
  const listed = new Set((m.entries ?? []).map((e) => e.path));
  const extra = [...seen.keys()].filter((p) => !listed.has(p));
  if (extra.length > 0) warnings.push(`목록에 없는 항목 ${extra.length}개는 쓰지 않습니다 (예: ${extra.slice(0, 3).join(', ')})`);
  for (const f of m.files ?? []) {
    if (!listed.has(f.entry)) problems.push(`첨부 ${f.key}의 내용이 목록에 없습니다`);
  }
  return { header: h, manifest: m, manifestSha256, problems, warnings, kept };
}

// ── 백업 안 저장소 설정 읽기 ──────────────────────────────────

function pgRows(t: PgTableDump): Record<string, string | null>[] {
  return t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i] ?? null])));
}

async function backupBackends(manifest: BackupManifest, kept: Map<string, Buffer>, sqliteCopy: string | null): Promise<BackendRowLike[]> {
  if (manifest.db.provider === 'sqlite') {
    if (!sqliteCopy) return [];
    const { SqliteProvider } = await import('@fieldstack/core');
    const db = new SqliteProvider({ connectionString: sqliteCopy });
    await db.connect();
    try {
      return await db.query<BackendRowLike & Record<string, unknown>>('SELECT id, kind, name, config, secret_ciphertext FROM storage_backends');
    } catch {
      return [];
    } finally {
      await db.query('PRAGMA journal_mode = DELETE').catch(() => undefined);
      await db.disconnect();
    }
  }
  const data = kept.get(`${PG_ENTRY_PREFIX}storage_backends.jsonl`);
  if (!data) return [];
  return pgRows(decodePgTable(data)).map((r) => ({
    id: r['id'] ?? '',
    kind: r['kind'] ?? '',
    name: r['name'] ?? '',
    config: r['config'] ?? '{}',
    secret_ciphertext: r['secret_ciphertext'] ?? null,
  }));
}

/** 백업에 키가 들어 있고 이 환경에 키가 없으면 백업의 키로 S3 키를 푼다 */
function boxFor(target: RestoreTarget, keyData: Buffer | null, tmpDir: string): SecretBox {
  const own = new SecretBox({ env: target.env, keyFile: target.paths.secretKeyFile });
  if (!keyData || own.source !== 'none') return own;
  const file = path.join(tmpDir, 'secret.key');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(file, keyData, { mode: PRIVATE_FILE_MODE });
  return new SecretBox({ env: {}, keyFile: file });
}

function localPathFor(uploadsDir: string, key: string): string {
  if (!key || key.includes('\\') || key.split('/').some((p) => p === '' || p === '.' || p === '..')) {
    throw new RestoreError('RESTORE_BAD_KEY', `첨부 위치가 올바르지 않습니다: ${JSON.stringify(key.slice(0, 80))}`, '백업 파일이 손상됐을 수 있습니다.');
  }
  const full = path.resolve(uploadsDir, ...key.split('/'));
  const rel = path.relative(path.resolve(uploadsDir), full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new RestoreError('RESTORE_BAD_KEY', `첨부 위치가 로컬 저장소 밖을 가리킵니다: ${key}`, '백업 파일이 손상됐을 수 있습니다.');
  }
  return full;
}

async function existingLocal(file: string): Promise<string | null> {
  try {
    return sha256(await fs.promises.readFile(file));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

// ── 미리보기 ─────────────────────────────────────────────────

export interface PlanOptions {
  attachments: AttachmentMode;
  /** 앱 안 복원: 이미 연결된 지금 DB (대상 DB를 새로 열지 않음) */
  currentDb?: DbProvider;
}

export async function planRestore(file: string, target: RestoreTarget, options: PlanOptions): Promise<RestorePlan> {
  const checks: RestoreCheck[] = [];
  const block = (title: string, detail?: string) => checks.push({ level: 'block', title, ...(detail ? { detail } : {}) });
  const warn = (title: string, detail?: string) => checks.push({ level: 'warn', title, ...(detail ? { detail } : {}) });
  const info = (title: string, detail?: string) => checks.push({ level: 'info', title, ...(detail ? { detail } : {}) });
  const ok = (title: string, detail?: string) => checks.push({ level: 'ok', title, ...(detail ? { detail } : {}) });

  const tmpDir = path.join(target.paths.root, `.restore-preview-${crypto.randomBytes(4).toString('hex')}`);
  const sqliteCopy = path.join(tmpDir, 'fieldstack.db');
  try {
    const inspection = await inspectArchive(file, {
      keep: (e) => e === `${PG_ENTRY_PREFIX}storage_backends.jsonl` || e === SECRET_KEY_ENTRY || e === CONFIG_ENTRY,
      extractSqliteTo: sqliteCopy,
    });
    const archiveSha256 = await fileHash(file);
    const manifest = inspection.manifest;
    for (const p of inspection.problems) block('백업 파일 확인', p);
    for (const w of inspection.warnings) warn('백업 파일', w);
    if (!manifest) {
      return emptyPlan(file, archiveSha256, checks, target, options);
    }
    if (inspection.problems.length === 0) {
      ok('백업 파일 확인', `항목 ${manifest.entries.length}개의 SHA-256이 모두 맞습니다 (첨부 ${manifest.totals.files}개, ${manifest.totals.fileBytes} bytes, 표 행 ${manifest.totals.tableRows}개)`);
    }

    // 버전
    const appVersion = readAppVersion();
    info('버전', `백업: 앱 ${manifest.app.version} (${manifest.createdAt}) · 이 프로그램: ${appVersion}${versionNote(manifest.app.version, appVersion)}`);
    let pendingMigrations = 0;
    const backupSet = new Set(manifest.db.migrations.map((m) => `${m.module}/${m.filename}`));
    for (const m of manifest.db.migrations) {
      const f = migrationFilePath(m.module, m.filename, target.dirs);
      if (!f || !fs.existsSync(f)) {
        block('프로그램이 백업보다 오래됨', `마이그레이션 ${m.module}/${m.filename}이(가) 이 프로그램에 없습니다 — 백업을 만든 버전 이상으로 프로그램을 업데이트한 뒤 복원하세요 (모듈이 빠졌다면 그 모듈을 넣으세요).`);
      } else if (m.sha256 && fileSha256(f) !== m.sha256) {
        warn('마이그레이션 내용이 다름', `${m.module}/${m.filename}의 내용이 백업 때와 다릅니다 — 표 모양이 달라졌을 수 있습니다.`);
      }
    }
    const modulesInBackup = new Set(manifest.db.migrations.map((m) => m.module));
    for (const mod of modulesInBackup) {
      const dir = mod === 'core' ? target.dirs.coreDir : path.join(target.dirs.modulesDir, mod, 'backend', 'migrations');
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir).filter((n) => n.endsWith('.sql'));
      } catch {
        names = [];
      }
      pendingMigrations += names.filter((n) => !backupSet.has(`${mod}/${n}`)).length;
    }
    if (pendingMigrations > 0) info('새 마이그레이션', `이 프로그램이 더 새 버전이라 복원하면서 마이그레이션 ${pendingMigrations}개를 더 적용합니다 (같은 단계 안 — 실패하면 되돌림).`);

    // DB 종류
    let provider = target.provider;
    let adoptProvider = false;
    if (manifest.db.provider !== target.provider) {
      if (!target.installed && target.providerSource === 'default') {
        provider = manifest.db.provider;
        adoptProvider = true;
        info('DB 종류', `이 환경에 DB 설정이 없어 백업과 같은 ${provider === 'sqlite' ? 'SQLite' : 'PostgreSQL'}로 복원합니다.`);
      } else {
        block(
          'DB 종류가 다름',
          `백업은 ${manifest.db.provider === 'sqlite' ? 'SQLite' : 'PostgreSQL'}, 이 환경은 ${target.provider === 'sqlite' ? 'SQLite' : 'PostgreSQL'}입니다. SQLite↔PostgreSQL 사이 복원은 지원하지 않습니다 — 같은 종류의 DB를 쓰는 환경에 복원하세요.`,
        );
      }
    } else {
      ok('DB 종류', `${provider === 'sqlite' ? 'SQLite' : 'PostgreSQL'} → ${provider === 'sqlite' ? 'SQLite' : 'PostgreSQL'}`);
    }
    if (provider === 'postgres' && !target.databaseUrlSet && !options.currentDb) {
      block('PostgreSQL 주소 없음', '이 환경의 DATABASE_URL(또는 설정 파일 db.url)을 정한 뒤 다시 하세요.');
    }

    // 대상 DB 상태
    let existingUsers: number | null = null;
    let existingTables: number | null = null;
    const dbLabel = provider === 'sqlite' ? target.sqlitePath : '(PostgreSQL — DATABASE_URL의 DB)';
    if (!checks.some((c) => c.level === 'block' && c.title.startsWith('PostgreSQL'))) {
      const sqliteExists = provider === 'sqlite' && fs.existsSync(target.sqlitePath);
      if (options.currentDb || provider === 'postgres' || sqliteExists) {
        let db: DbProvider | null = null;
        try {
          db = options.currentDb ?? (await target.connect(provider, target.sqlitePath));
          const tables = await listTables(db);
          existingTables = tables.length;
          if (tables.includes('users')) existingUsers = (await countRows(db, ['users']))[0]?.rows ?? 0;
        } catch (err) {
          block('대상 DB에 연결하지 못함', (err as Error).message);
        } finally {
          if (db && !options.currentDb) await db.disconnect().catch(() => undefined);
        }
      }
    }
    if (existingTables && existingTables > 0) {
      warn(
        '지금 데이터를 바꿈',
        `대상 DB의 표 ${existingTables}개(사용자 ${existingUsers ?? 0}명)를 백업 내용으로 바꿉니다. ${provider === 'sqlite' ? '원래 DB 파일은 .before-restore-<시각>으로 남깁니다.' : '한 트랜잭션으로 바꿔 실패하면 그대로 남습니다. DB가 Fieldstack 전용이어야 합니다(이 스키마의 모든 표를 바꿈).'} 복원 전에 지금 상태를 자동으로 한 번 백업합니다.`,
      );
    } else {
      ok('대상 DB', `${dbLabel} — 비어 있음 (새 환경)`);
    }

    // 키
    const keyData = inspection.kept.get(SECRET_KEY_ENTRY) ?? null;
    const box = boxFor(target, keyData, tmpDir);
    const ownBox = new SecretBox({ env: target.env, keyFile: target.paths.secretKeyFile });
    const backupFp = manifest.keys.find((k) => k.name.startsWith('secret.key'))?.fingerprint ?? null;
    const ownFp = ownBox.fingerprint();
    let keyMatches: boolean | null = null;
    if (backupFp) {
      keyMatches = ownFp === backupFp;
      if (keyMatches) ok('암호화 키', '이 환경의 secret.key(또는 ENCRYPTION_KEY)가 백업 때와 같습니다 — 저장한 S3·API 키를 그대로 씁니다.');
      else if (keyData && ownBox.source !== 'env') info('암호화 키', `백업에 든 secret.key로 바꿉니다${ownBox.source === 'file' ? ' (지금 키 파일은 secret.key.before-restore-<시각>으로 남김)' : ''}.`);
      else warn('암호화 키가 다름', '저장소(S3) 접근 키와 외부 API 키를 풀지 못합니다. 첨부는 백업에 들어 있어 그대로 되살리고(S3에 닿지 않으면 로컬로), 키는 복원 뒤 관리자 화면에서 다시 넣으면 됩니다.');
    } else {
      info('암호화 키', '백업할 때 저장한 키가 없었습니다 (S3·API 키 없음).');
    }

    // 저장소·첨부
    const backends = await backupBackends(manifest, inspection.kept, fs.existsSync(sqliteCopy) ? sqliteCopy : null);
    const rowById = new Map(backends.map((b) => [b.id, b]));
    const filesBy = new Map<string, ManifestFile[]>();
    for (const f of manifest.files) {
      const list = filesBy.get(f.backendId) ?? [];
      list.push(f);
      filesBy.set(f.backendId, list);
    }
    const actions: RestorePlan['actions'] = {};
    const plans: BackendPlan[] = [];
    let localBytes = 0;
    for (const summary of manifest.storage.backends) {
      const list = filesBy.get(summary.id) ?? [];
      const plan: BackendPlan = {
        id: summary.id,
        kind: summary.kind,
        name: summary.name,
        location: summary.location,
        files: list.length,
        bytes: list.reduce((n, f) => n + f.size, 0),
        restoreTo: summary.id === 'local' || options.attachments === 'local' ? 'local' : 'original',
        reachable: true,
        reason: null,
        write: 0,
        same: 0,
        conflict: 0,
      };
      let driver: StorageDriver | null = null;
      if (plan.restoreTo === 'original' && list.length > 0) {
        const row = rowById.get(summary.id);
        try {
          if (!row) throw new StorageUnavailableError('STORAGE_IO', '백업 안에 이 저장소 설정이 없습니다');
          driver = buildDriver(row, box, { localRoot: target.paths.uploadsDir, ...(target.timeoutMs ? { timeoutMs: target.timeoutMs } : {}) }).driver;
          await driver.stat(list[0]!.key);
        } catch (err) {
          driver = null;
          plan.reachable = false;
          plan.reason = err instanceof StorageUnavailableError ? `[${err.code}] ${err.message}` : (err as Error).message;
          if (options.attachments === 'original') {
            block(`저장소 "${summary.name}"에 닿지 않음`, `${plan.reason} — 그 저장소를 연결하거나, 첨부를 로컬로 되살리기(--attachments local)를 고르세요.`);
          } else {
            plan.restoreTo = 'local';
            warn(`저장소 "${summary.name}" → 로컬로 되살림`, `${plan.reason}. 이 저장소의 첨부 ${list.length}개를 로컬(데이터 폴더/uploads)에 되살리고, 기록과 규칙을 로컬로 바꿉니다. 나중에 저장소를 고친 뒤 관리자 → 저장소의 옮기기로 다시 옮길 수 있습니다.`);
          }
        }
      }
      for (const f of list) {
        let action: 'write' | 'same' | 'conflict';
        if (plan.restoreTo === 'local') {
          const existing = await existingLocal(localPathFor(target.paths.uploadsDir, f.key));
          action = existing === null ? 'write' : existing === f.sha256 ? 'same' : 'conflict';
          if (action === 'write') localBytes += f.size;
        } else if (driver) {
          try {
            const st = await driver.stat(f.key);
            if (!st) action = 'write';
            else action = sha256(await driver.get(f.key)) === f.sha256 ? 'same' : 'conflict';
          } catch (err) {
            if (err instanceof StorageNotFoundError) action = 'write';
            else throw err;
          }
        } else {
          action = 'write';
        }
        actions[f.entry] = action;
        plan[action] += 1;
      }
      if (plan.conflict > 0) {
        block(
          `저장소 "${summary.name}"에 내용이 다른 파일이 있음`,
          `같은 위치에 다른 내용의 파일 ${plan.conflict}개가 있어 덮어쓰지 않습니다. 다른 데이터 폴더·저장소에 복원하거나 그 파일을 먼저 치우세요.`,
        );
      }
      if (list.length > 0 && plan.conflict === 0) {
        ok(`첨부: ${summary.name}`, `${list.length}개 → ${plan.restoreTo === 'local' ? '로컬' : '원래 저장소'} (새로 씀 ${plan.write}, 이미 같음 ${plan.same})`);
      }
      plans.push(plan);
    }
    if (manifest.missingFiles.length > 0) {
      warn('백업에 없는 첨부', `백업할 때 이미 저장소에 없던 첨부 ${manifest.missingFiles.length}개는 되살릴 수 없습니다.`);
    }
    for (const w of manifest.warnings) info('백업 때 남긴 메모', w);

    // 공간
    const dbBytes = manifest.entries.filter((e) => e.path.startsWith('db/')).reduce((n, e) => n + e.size, 0);
    const disk = diskOf(fs.existsSync(target.paths.root) ? target.paths.root : path.dirname(target.paths.root));
    if (disk && disk.availableBytes < localBytes + dbBytes * 2 + 32 * 1024 * 1024) {
      block('공간 부족', `데이터 폴더 디스크에 남은 공간 ${Math.round(disk.availableBytes / 1048576)}MB, 필요 약 ${Math.round((localBytes + dbBytes * 2) / 1048576 + 32)}MB`);
    }

    const blocked = checks.some((c) => c.level === 'block');
    return {
      file,
      archiveSha256,
      manifestSha256: inspection.manifestSha256 ?? '',
      manifest,
      checks,
      blocked,
      provider,
      adoptProvider,
      target: { dataDir: target.paths.root, db: dbLabel, installed: target.installed, existingUsers, existingTables },
      backends: plans,
      actions,
      pendingMigrations,
      keyIncluded: keyData !== null,
      keyMatches,
      needsPreBackup: (existingTables ?? 0) > 0,
      options: { attachments: options.attachments },
    };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function emptyPlan(file: string, archiveSha256: string, checks: RestoreCheck[], target: RestoreTarget, options: PlanOptions): RestorePlan {
  return {
    file,
    archiveSha256,
    manifestSha256: '',
    manifest: null,
    checks,
    blocked: true,
    provider: target.provider,
    adoptProvider: false,
    target: { dataDir: target.paths.root, db: '', installed: target.installed, existingUsers: null, existingTables: null },
    backends: [],
    actions: {},
    pendingMigrations: 0,
    keyIncluded: false,
    keyMatches: null,
    needsPreBackup: false,
    options: { attachments: options.attachments },
  };
}

/** 화면·CLI용 요약 (manifest의 긴 목록은 뺌) */
export function planSummaryJson(plan: RestorePlan): Record<string, unknown> {
  const m = plan.manifest;
  return {
    file: path.basename(plan.file),
    blocked: plan.blocked,
    checks: plan.checks,
    backup: m
      ? {
          id: m.id,
          createdAt: m.createdAt,
          trigger: m.trigger,
          appVersion: m.app.version,
          provider: m.db.provider,
          tables: m.db.tables,
          totals: m.totals,
          modules: m.modules,
          keys: m.keys.map((k) => ({ name: k.name, included: k.included, ifMissing: k.ifMissing })),
          missingFiles: m.missingFiles.length,
        }
      : null,
    provider: plan.provider,
    target: plan.target,
    backends: plan.backends,
    pendingMigrations: plan.pendingMigrations,
    keyIncluded: plan.keyIncluded,
    keyMatches: plan.keyMatches,
    needsPreBackup: plan.needsPreBackup,
    options: plan.options,
  };
}

// ── 실행 ─────────────────────────────────────────────────────

export interface ApplyHooks {
  /** 시험용: 단계마다 (던지면 그 단계에서 실패) */
  onStep?: (step: string) => void | Promise<void>;
}

export interface RestoreResult {
  backupId: string;
  provider: 'sqlite' | 'postgres';
  files: { written: number; same: number; toLocal: number };
  tables: number;
  rows: number;
  previousDbFile: string | null;
  previousKeyFile: string | null;
  previousJwtKeyFile: string | null;
  remappedBackends: string[];
  warnings: string[];
}

function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

/**
 * 백업에 든 로그인 키(jwt.key) 되살리기. 환경변수로 둘 다 정한 환경에서는 파일을 쓰지 않으므로 그대로 둔다.
 * 지금 파일과 다르면 지금 것을 옆에 남기고 바꾼다. 반환: 옆에 남긴 예전 파일
 */
function restoreJwtKeyFile(target: RestoreTarget, data: Buffer | null, warnings: string[]): string | null {
  if (!data) return null;
  if (envValue(target.env, 'JWT_SECRET') !== undefined && envValue(target.env, 'JWT_REFRESH_SECRET') !== undefined) return null;
  const text = data.toString('utf8');
  const incoming = parseJwtKeyFile(text);
  if (!incoming) {
    warnings.push('백업의 jwt.key 모양이 맞지 않아 쓰지 않았습니다 — 다시 로그인하면 됩니다.');
    return null;
  }
  const file = target.paths.jwtKeyFile;
  let previous: string | null = null;
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file).equals(data)) return null;
    previous = `${file}.before-restore-${stamp()}`;
    fs.renameSync(file, previous);
  }
  writeFileAtomic(file, text, { mode: PRIVATE_FILE_MODE });
  return previous;
}

async function runPendingMigrations(db: DbProvider, manifest: BackupManifest, dirs: MigrationDirs): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', dirs.coreDir).run();
  const modules = [...new Set(manifest.db.migrations.map((m) => m.module))].filter((m) => m !== 'core');
  for (const mod of modules) {
    const dir = path.join(dirs.modulesDir, mod, 'backend', 'migrations');
    if (fs.existsSync(dir)) await new FileMigrationRunner(db, mod, dir).run();
  }
}

async function remapToLocal(db: DbProvider, backendIds: string[]): Promise<void> {
  const at = new Date().toISOString();
  for (const id of backendIds) {
    await db.query('UPDATE storage_files SET backend_id = $1, updated_at = $2 WHERE backend_id = $3', ['local', at, id]);
    await db.query('UPDATE storage_rules SET backend_id = $1, updated_at = $2 WHERE backend_id = $3', ['local', at, id]);
    await db.query('UPDATE storage_backends SET last_status = NULL, last_error = NULL WHERE id = $1', [id]);
  }
}

/**
 * 미리보기(plan)대로 복원한다. plan.blocked면 바로 거절. 묶음을 다시 읽으며 항목마다 미리보기 때의 SHA-256과 맞춰 본다
 * (그사이 파일이 바뀌었으면 멈춤). DB를 바꾸기 전에 실패하면 이번에 쓴 첨부를 지우고 RestoreError.
 */
export async function applyRestore(plan: RestorePlan, target: RestoreTarget, hooks: ApplyHooks = {}): Promise<RestoreResult> {
  if (plan.blocked || !plan.manifest) {
    throw new RestoreError('RESTORE_BLOCKED', '미리보기에서 막힌 항목이 있어 복원하지 않았습니다.', '미리보기의 "막힘" 항목을 해결한 뒤 다시 하세요.');
  }
  const manifest = plan.manifest;
  const expected = new Map(manifest.entries.map((e) => [e.path, e]));
  const fileByEntry = new Map(manifest.files.map((f) => [f.entry, f]));
  const backendPlan = new Map(plan.backends.map((b) => [b.id, b]));
  const sqliteTarget = target.sqlitePath;
  const sqliteTmp = plan.provider === 'sqlite' ? `${sqliteTarget}.restore-${manifest.id}.tmp` : null;
  const tmpDir = path.join(target.paths.root, `.restore-${manifest.id}`);
  const written: { backend: string; key: string; local: string | null; driver: StorageDriver | null }[] = [];
  const pgTables: PgTableDump[] = [];
  let configData: Buffer | null = null;
  let keyData: Buffer | null = null;
  let jwtKeyData: Buffer | null = null;
  let sawManifest = false;
  const seen = new Set<string>();
  const warnings: string[] = [];
  let dbSwitched = false;

  const rollbackFiles = async (): Promise<string[]> => {
    const done: string[] = [];
    for (const w of written.reverse()) {
      try {
        if (w.local) await fs.promises.rm(w.local, { force: true });
        else if (w.driver) await w.driver.remove(w.key);
        done.push(`${w.backend}:${w.key}`);
      } catch {
        // 못 지운 것은 남김 (어느 기록도 가리키지 않는 파일)
      }
    }
    return done;
  };

  // 원래 저장소에 쓸 드라이버 (미리보기 때 닿았던 것). 저장소 설정은 백업 안 DB에서 읽는다 — 묶음에서 DB 항목이 첨부보다 앞에 있다.
  const drivers = new Map<string, StorageDriver>();
  let backendRows: BackendRowLike[] | null = null;
  const rowFor = async (id: string): Promise<BackendRowLike> => {
    if (!backendRows) {
      if (plan.provider === 'sqlite' && sqliteTmp) {
        const copy = path.join(tmpDir, 'rows.db');
        await fs.promises.mkdir(tmpDir, { recursive: true });
        await fs.promises.copyFile(sqliteTmp, copy);
        backendRows = await backupBackends(manifest, new Map(), copy);
      } else {
        const t = pgTables.find((x) => x.name === 'storage_backends');
        backendRows = await backupBackends(manifest, t ? new Map([[`${PG_ENTRY_PREFIX}storage_backends.jsonl`, Buffer.from(`${[JSON.stringify({ table: t.name, columns: t.columns }), ...t.rows.map((r) => JSON.stringify(r))].join('\n')}\n`)]]) : new Map(), null);
      }
    }
    const row = backendRows.find((r) => r.id === id);
    if (!row) throw new RestoreError('RESTORE_STORAGE_UNAVAILABLE', `백업 안에 저장소 ${id} 설정이 없습니다`, '첨부를 로컬로 되살리기를 고르세요.');
    return row;
  };

  try {
    await hooks.onStep?.('start');
    if (sqliteTmp) await fs.promises.rm(sqliteTmp, { force: true });

    // 1. 묶음 다시 읽기 + 첨부 쓰기
    await readTarGz(plan.file, async ({ path: entry, data }) => {
      if (entry === MANIFEST_ENTRY) {
        if (sha256(data) !== plan.manifestSha256) throw new RestoreError('RESTORE_CHANGED', '미리보기 뒤에 백업 파일이 바뀌었습니다.', '다시 미리보기 하세요.');
        sawManifest = true;
        return;
      }
      const exp = expected.get(entry);
      if (!exp) return;
      if (sha256(data) !== exp.sha256) throw new RestoreError('RESTORE_CHANGED', `백업 파일의 항목 ${entry}이(가) 미리보기 때와 다릅니다.`, '백업 파일이 손상됐거나 바뀌었습니다. 다시 미리보기 하세요.');
      seen.add(entry);
      if (entry === SQLITE_ENTRY && sqliteTmp) {
        await fs.promises.mkdir(path.dirname(sqliteTmp), { recursive: true });
        await fs.promises.writeFile(sqliteTmp, data, { mode: PRIVATE_FILE_MODE });
        return;
      }
      if (entry.startsWith(PG_ENTRY_PREFIX)) {
        pgTables.push(decodePgTable(data));
        return;
      }
      if (entry === CONFIG_ENTRY) {
        configData = data;
        return;
      }
      if (entry === SECRET_KEY_ENTRY) {
        keyData = data;
        return;
      }
      if (entry === JWT_KEY_ENTRY) {
        jwtKeyData = data;
        return;
      }
      const f = fileByEntry.get(entry);
      if (!f) return;
      const action = plan.actions[entry];
      if (action !== 'write') return;
      const bp = backendPlan.get(f.backendId);
      if (!bp || bp.restoreTo === 'local') {
        const dest = localPathFor(target.paths.uploadsDir, f.key);
        if ((await existingLocal(dest)) !== null) {
          throw new RestoreError('RESTORE_CONFLICT', `로컬에 같은 위치의 파일이 생겼습니다: ${f.key}`, '다시 미리보기 하세요.');
        }
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        const tmp = `${dest}.${process.pid}.restore.tmp`;
        await fs.promises.writeFile(tmp, data);
        await fs.promises.rename(tmp, dest);
        written.push({ backend: 'local', key: f.key, local: dest, driver: null });
      } else {
        let driver = drivers.get(f.backendId);
        if (!driver) {
          // 미리보기에서 닿았던 저장소 — 같은 키로 다시 만든다 (백업 안 설정)
          const row = await rowFor(f.backendId);
          driver = buildDriver(row, boxFor(target, keyData as Buffer | null, tmpDir), { localRoot: target.paths.uploadsDir, ...(target.timeoutMs ? { timeoutMs: target.timeoutMs } : {}) }).driver;
          drivers.set(f.backendId, driver);
        }
        if (await driver.stat(f.key)) {
          throw new RestoreError('RESTORE_CONFLICT', `저장소 "${bp.name}"에 같은 위치의 파일이 생겼습니다: ${f.key}`, '다시 미리보기 하세요.');
        }
        await driver.put(f.key, data);
        written.push({ backend: f.backendId, key: f.key, local: null, driver });
      }
      await hooks.onStep?.('file');
    });
    if (!sawManifest) throw new RestoreError('RESTORE_CHANGED', '백업 파일 끝의 목록을 읽지 못했습니다.', '다시 미리보기 하세요.');
    for (const p of expected.keys()) {
      if (!seen.has(p)) throw new RestoreError('RESTORE_CHANGED', `백업 파일에서 항목 ${p}이(가) 사라졌습니다.`, '다시 미리보기 하세요.');
    }
    await hooks.onStep?.('files-done');

    // 2. DB
    const remap = plan.backends.filter((b) => b.id !== 'local' && b.restoreTo === 'local' && b.files > 0).map((b) => b.id);
    const expectedRows = new Map(manifest.db.tables.map((t) => [t.name, t.rows]));
    let tables = 0;
    let rows = 0;
    let previousDbFile: string | null = null;
    if (plan.provider === 'sqlite' && sqliteTmp) {
      const { SqliteProvider } = await import('@fieldstack/core');
      const db = new SqliteProvider({ connectionString: sqliteTmp });
      await db.connect();
      try {
        const integrity = await sqliteIntegrity(db);
        if (integrity !== 'ok') throw new RestoreError('RESTORE_DB_INVALID', `백업의 SQLite 파일 검사 실패: ${integrity}`, '다른 백업을 쓰세요.');
        for (const t of await countRows(db, [...expectedRows.keys()])) {
          if (t.rows !== expectedRows.get(t.name)) throw new RestoreError('RESTORE_DB_INVALID', `표 ${t.name}의 행 수가 목록과 다릅니다`, '다른 백업을 쓰세요.');
          rows += t.rows;
        }
        tables = expectedRows.size;
        if (remap.length > 0) await remapToLocal(db, remap);
        await hooks.onStep?.('db-prepared');
        await runPendingMigrations(db, manifest, target.dirs);
        await db.query('PRAGMA journal_mode = DELETE');
      } finally {
        await db.disconnect();
      }
      // 바꾸기: 지금 파일은 옆에 남기고, 검사한 사본을 제자리로
      await hooks.onStep?.('db-switch');
      if (fs.existsSync(sqliteTarget)) {
        previousDbFile = `${sqliteTarget}.before-restore-${stamp()}`;
        fs.renameSync(sqliteTarget, previousDbFile);
        for (const extra of ['-wal', '-shm']) {
          if (fs.existsSync(sqliteTarget + extra)) fs.renameSync(sqliteTarget + extra, previousDbFile + extra);
        }
      }
      try {
        fs.renameSync(sqliteTmp, sqliteTarget);
      } catch (err) {
        if (previousDbFile) {
          fs.renameSync(previousDbFile, sqliteTarget);
          for (const extra of ['-wal', '-shm']) {
            if (fs.existsSync(previousDbFile + extra)) fs.renameSync(previousDbFile + extra, sqliteTarget + extra);
          }
          previousDbFile = null;
        }
        throw err;
      }
      dbSwitched = true;
    } else {
      const db = await target.connect('postgres', target.sqlitePath);
      try {
        const r = await restorePostgres(db, {
          tables: pgTables,
          migrations: manifest.db.migrations,
          expectedRows,
          dirs: target.dirs,
          afterData: remap.length > 0 ? (tx) => remapToLocal(tx, remap) : undefined,
          runPending: (tx) => runPendingMigrations(tx, manifest, target.dirs),
          onStep: async (s) => {
            await hooks.onStep?.(`pg-${s}`);
          },
        } as Parameters<typeof restorePostgres>[1]);
        tables = r.tables;
        rows = r.rows;
      } finally {
        await db.disconnect().catch(() => undefined);
      }
      dbSwitched = true;
    }
    await hooks.onStep?.('db-done');

    // 3. 키·설정·설치 표시 (DB가 바뀐 뒤 — 여기서 실패해도 데이터는 복원됨)
    let previousKeyFile: string | null = null;
    const kd = keyData as Buffer | null;
    if (kd) {
      const own = new SecretBox({ env: target.env, keyFile: target.paths.secretKeyFile });
      if (own.source === 'env') {
        if (!plan.keyMatches) warnings.push('ENCRYPTION_KEY 환경변수가 백업의 키와 달라 백업의 secret.key를 쓰지 않았습니다 — S3·API 키를 다시 넣으세요.');
      } else if (!plan.keyMatches) {
        if (fs.existsSync(target.paths.secretKeyFile)) {
          previousKeyFile = `${target.paths.secretKeyFile}.before-restore-${stamp()}`;
          fs.renameSync(target.paths.secretKeyFile, previousKeyFile);
        }
        writeFileAtomic(target.paths.secretKeyFile, kd.toString('utf8'), { mode: PRIVATE_FILE_MODE });
      }
    }
    const previousJwtKeyFile = restoreJwtKeyFile(target, jwtKeyData as Buffer | null, warnings);
    const configCopy = writeInstallFiles(target, plan, manifest, configData);
    if (configCopy) warnings.push(`백업의 설정 파일은 덮어쓰지 않고 참고용으로 남겼습니다: ${configCopy}`);
    await hooks.onStep?.('done');
    const toLocal = plan.backends.filter((b) => b.id !== 'local' && b.restoreTo === 'local').reduce((n, b) => n + b.files, 0);
    if (remap.length > 0) warnings.push(`저장소 ${remap.join(', ')}의 첨부를 로컬로 되살리고 기록·규칙을 로컬로 바꿨습니다.`);
    return {
      backupId: manifest.id,
      provider: plan.provider,
      files: { written: written.length, same: Object.values(plan.actions).filter((a) => a === 'same').length, toLocal },
      tables,
      rows,
      previousDbFile,
      previousKeyFile,
      previousJwtKeyFile,
      remappedBackends: remap,
      warnings,
    };
  } catch (err) {
    if (dbSwitched) {
      // DB는 이미 바뀜 — 첨부는 지우지 않는다 (새 DB가 가리킴)
      throw err instanceof RestoreError
        ? err
        : new RestoreError('RESTORE_AFTER_DB', `DB는 복원했지만 마무리하지 못했습니다: ${(err as Error).message}`, '설정 파일·설치 표시를 확인하세요. 데이터는 백업 내용으로 바뀌었습니다.');
    }
    const rolledBack = await rollbackFiles();
    if (sqliteTmp) await fs.promises.rm(sqliteTmp, { force: true }).catch(() => undefined);
    const code = (err as NodeJS.ErrnoException).code;
    if (err instanceof RestoreError) throw new RestoreError(err.code, err.message, `${err.hint} 기존 데이터는 그대로입니다.`, rolledBack);
    if (err instanceof StorageUnavailableError) {
      throw new RestoreError('RESTORE_STORAGE_UNAVAILABLE', `첨부를 쓰는 중 저장소에 연결하지 못했습니다: [${err.code}] ${err.message}`, '저장소를 고치거나 첨부를 로컬로 되살리기를 고른 뒤 다시 하세요. 기존 데이터는 그대로입니다.', rolledBack);
    }
    if (code === 'ENOSPC') {
      throw new RestoreError('RESTORE_NO_SPACE', '디스크 공간이 모자라 복원을 멈췄습니다.', '공간을 비운 뒤 다시 하세요. 기존 데이터는 그대로입니다.', rolledBack);
    }
    throw new RestoreError('RESTORE_FAILED', `복원하지 못했습니다: ${(err as Error).message}`, '기존 데이터는 그대로입니다. 서버 로그를 확인하세요.', rolledBack);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 설치 표시·설정 파일. 지금 설정 파일이 있으면 DB 설정은 그대로 두고(이 환경의 DB에 복원했으므로), 백업의 DB 종류를 따랐을 때만
 * db.provider를 적는다. 백업 안 설정 파일(주소·포트 등)은 환경마다 달라 덮어쓰지 않고 참고용으로 옆에 남긴다.
 */
function writeInstallFiles(target: RestoreTarget, plan: RestorePlan, manifest: BackupManifest, configData: Buffer | null): string | null {
  const installId = manifest.db.installId ?? undefined;
  const now = new Date().toISOString();
  let existing: Record<string, unknown> | null = null;
  try {
    existing = JSON.parse(fs.readFileSync(target.paths.configFile, 'utf-8')) as Record<string, unknown>;
  } catch {
    existing = null;
  }
  const merged: Record<string, unknown> = existing ? { ...existing } : {};
  if (plan.adoptProvider) merged['db'] = { ...((merged['db'] as Record<string, unknown> | undefined) ?? {}), provider: plan.provider };
  merged['installedAt'] = merged['installedAt'] ?? now;
  if (installId) merged['installId'] = installId;
  writeFileAtomic(target.paths.configFile, JSON.stringify(merged, null, 2), { mode: PRIVATE_FILE_MODE });
  writeFileAtomic(target.paths.lockFile, JSON.stringify({ installedAt: now, ...(installId ? { installId } : {}), restoredFrom: manifest.id }, null, 2));
  fs.rmSync(target.paths.setupStateFile, { force: true });
  if (!configData) return null;
  const ref = path.join(target.paths.root, `restored-config-${manifest.id}.json`);
  writeFileAtomic(ref, configData.toString('utf8'), { mode: PRIVATE_FILE_MODE });
  return ref;
}
