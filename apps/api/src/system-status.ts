import fs from 'node:fs';
import path from 'node:path';

import type { AppServices } from './app';
import {
  currentUser,
  dataDirFailure,
  describeWriteCode,
  detectRuntimeKind,
  type DataDirCheck,
  type ProcessUser,
  type RuntimeKindInfo,
} from './config/data-dir-check';
import { getSettings, getSettingSources, type SettingSourceRow } from './config/settings';
import type { IntegrationStatus } from './integrations/service';
import { loadModulesFromDisk, parseModuleJson } from './loader';
import { ModuleRegistry, type ModuleFailure } from './module-registry';
import type { DbHealth, StatusSource } from './routes/health';
import { getLegacyData } from './setup/mode';
import type { BackendInfo } from './storage/service';
import { tunnelManager } from './tunnel/cloudflare-tunnel';

// ── 관리 상태 화면 (GET /admin/system/status) ──────────────────
//
// 관리자가 이 응답 하나로 앱 상태와 실패 원인을 알 수 있게 모은다:
// 설치 버전·실행 환경(사용자·주소·실행 방식·프록시)·데이터 폴더(쓰기·디스크)·DB(연결·마이그레이션)·
// 최근 백업·모듈(켜짐·실패 이유)·외부 API 연동·터널·공유 링크·서버 설정 출처, 그리고 "문제 목록".
// 비밀값(DB 비밀번호·JWT 키·API 키·터널 토큰·설치 코드)은 넣지 않는다 — 시험으로 확인(system-status.test.ts).

/** 서버가 실제로 듣는 주소 (index.ts가 listen 뒤에 알려 줌) */
export interface ListenInfo {
  address: string;
  port: number;
  family: string;
}

/** 런타임(ServerRuntime)이 주는 정보 */
export interface RuntimeInfoSource extends StatusSource {
  readonly startedAt: string;
  readonly listenInfo: ListenInfo | null;
  recheckDataDir(): DataDirCheck;
  readonly runtimeDeps: { coreMigrationsDir: string; modulesDir: string; env: NodeJS.ProcessEnv };
}

export type ProblemLevel = 'error' | 'warn' | 'info';

export interface Problem {
  level: ProblemLevel;
  area: 'data' | 'db' | 'modules' | 'runtime' | 'disk' | 'backup' | 'integrations' | 'network' | 'app' | 'storage';
  message: string;
  hint?: string;
}

export interface ModuleStatusRow {
  name: string;
  folder: string;
  displayName: string;
  version: string;
  /** module.json의 enabled */
  enabled: boolean;
  /** loaded: 올라감 · failed: 실패 · disabled: module.json에서 꺼짐 · not_loaded: 켜졌지만 안 올라감 */
  state: 'loaded' | 'failed' | 'disabled' | 'not_loaded';
  failure: Omit<ModuleFailure, 'name'> | null;
  missingDependencies: string[];
  /** 이 모듈을 끈 사용자 수 (사용자별 끄기 — 데이터는 남음) */
  usersDisabled: number;
  migrations: { applied: number; total: number; pending: string[] };
  /** <데이터 루트>/modules/<이름> 이 있는지 */
  dataFolderExists: boolean;
}

export interface SystemStatusReport {
  generatedAt: string;
  summary: { level: 'ok' | 'warn' | 'error'; problems: Problem[] };
  app: {
    version: string;
    release: Record<string, string> | null;
    node: string;
    platform: string;
    nodeEnv: string;
    startedAt: string;
    uptimeSec: number;
    mode: string;
  };
  runtime: {
    kind: RuntimeKindInfo;
    user: ProcessUser;
    listen: ListenInfo | null;
    host: { value: string; source: string };
    port: { value: number; source: string };
    trustProxy: { value: string; source: string };
  };
  dataDir: {
    path: string;
    source: string;
    writable: boolean;
    problems: { path: string; code: string; text: string }[];
    checkedAt: string;
    disk: { totalBytes: number; freeBytes: number; availableBytes: number } | null;
    usage: { totalBytes: number; files: number; partial: boolean; parts: { name: string; bytes: number }[] };
    legacyData: number;
  };
  db: {
    provider: 'postgres' | 'sqlite';
    health: DbHealth;
    latencyMs: number | null;
    location: { kind: 'sqlite'; file: string; sizeBytes: number | null } | { kind: 'postgres'; host: string; port: string; database: string };
    serverVersion: string | null;
    migrations: { scope: string; applied: number; total: number; pending: string[]; lastAppliedAt: string | null }[];
  };
  backups: {
    feature: 'available';
    folder: string;
    folderSource: string;
    sameDiskAsData: boolean | null;
    disk: { totalBytes: number; freeBytes: number; availableBytes: number } | null;
    schedule: { enabled: boolean; cron: string; timezone: string; nextRun: string | null };
    retention: { keepLast: number; maxAgeDays: number | null };
    includeSecretKey: boolean;
    running: { kind: string; trigger: string; startedAt: string; step: string } | null;
    lastSuccess: { finishedAt: string; file: string | null; sizeBytes: number | null; files: number | null } | null;
    lastFailure: { finishedAt: string; code: string; message: string; hint: string } | null;
    recent: { name: string; modifiedAt: string; sizeBytes: number; verified: boolean; trigger: string | null }[];
    /** 이전 도구(migrate-data)의 백업 폴더 (<데이터 루트>/backups) */
    otherFolder: string;
    note: string;
  };
  modules: ModuleStatusRow[];
  moduleNote: string;
  integrations: { keySource: string; items: IntegrationStatus[]; note: string };
  /** 파일 저장소별 연결·쓰기 상태 (단계 11). 로컬·NAS는 지금 짧게 시험한 결과, S3는 마지막 작업·시험 결과. */
  storage: { items: BackendInfo[]; note: string; error: string | null };
  tunnel: { running: boolean; mode: string | null; hasToken: boolean; binaryInstalled: boolean | null };
  sharing: { enabled: boolean; domainConfigured: boolean };
  settings: SettingSourceRow[];
}

const SOURCE_LABEL: Record<string, string> = { env: '환경변수', file: '설정 파일', default: '기본값' };

// ── 버전 ───────────────────────────────────────────────────────

export function readAppVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return process.env['npm_package_version'] ?? '0.0.0';
  }
}

/** 리눅스 배포 묶음(deploy/linux/build-release.sh)의 RELEASE 파일 */
export function readRelease(): Record<string, string> | null {
  try {
    const text = fs.readFileSync(path.join(__dirname, '..', 'RELEASE'), 'utf-8');
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
      const m = /^([a-z_]+)=(.*)$/.exec(line.trim());
      if (m) out[m[1]!] = m[2]!;
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

// ── 디스크 ─────────────────────────────────────────────────────

export function diskOf(dir: string): SystemStatusReport['dataDir']['disk'] {
  try {
    const s = fs.statfsSync(dir);
    return { totalBytes: s.blocks * s.bsize, freeBytes: s.bfree * s.bsize, availableBytes: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

interface Budget {
  entries: number;
  until: number;
  partial: boolean;
}

async function sizeOf(target: string, budget: Budget): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  const stack = [target];
  while (stack.length > 0) {
    const p = stack.pop()!;
    if (budget.entries <= 0 || Date.now() > budget.until) {
      budget.partial = true;
      break;
    }
    budget.entries -= 1;
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      try {
        for (const name of await fs.promises.readdir(p)) stack.push(path.join(p, name));
      } catch {
        budget.partial = true;
      }
    } else {
      bytes += st.size;
      files += 1;
    }
  }
  return { bytes, files };
}

const KNOWN_PARTS = new Set(['db', 'uploads', 'modules', 'backups']);

async function dataUsage(root: string): Promise<SystemStatusReport['dataDir']['usage']> {
  const budget: Budget = { entries: 200_000, until: Date.now() + 3_000, partial: false };
  const parts = new Map<string, number>();
  let totalBytes = 0;
  let files = 0;
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(root);
  } catch {
    return { totalBytes: 0, files: 0, partial: true, parts: [] };
  }
  for (const name of names) {
    const r = await sizeOf(path.join(root, name), budget);
    const key = KNOWN_PARTS.has(name) ? name : 'other';
    parts.set(key, (parts.get(key) ?? 0) + r.bytes);
    totalBytes += r.bytes;
    files += r.files;
  }
  return {
    totalBytes,
    files,
    partial: budget.partial,
    parts: Array.from(parts, ([name, bytes]) => ({ name, bytes })).sort((a, b) => b.bytes - a.bytes),
  };
}

function fileSize(file: string): number | null {
  try {
    let n = fs.statSync(file).size;
    for (const extra of ['-wal', '-shm']) {
      try {
        n += fs.statSync(file + extra).size;
      } catch {
        // 없으면 건너뜀
      }
    }
    return n;
  } catch {
    return null;
  }
}

// ── DB ────────────────────────────────────────────────────────

function pgLocation(url: string | undefined): { kind: 'postgres'; host: string; port: string; database: string } {
  // 비밀번호·사용자 이름은 넣지 않는다
  try {
    const u = new URL(url ?? '');
    return { kind: 'postgres', host: u.hostname || '(없음)', port: u.port || '5432', database: u.pathname.replace(/^\//, '') || '(기본)' };
  } catch {
    return { kind: 'postgres', host: '(읽지 못함)', port: '', database: '' };
  }
}

function sqlFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
  } catch {
    return [];
  }
}

const DB_HINTS: Record<string, string> = {
  DB_UNREACHABLE: 'DB 서버가 켜져 있는지, 주소·포트가 맞는지 확인하세요. 다시 연결되면 저절로 정상으로 돌아옵니다.',
  DB_AUTH: 'DB 사용자 이름·비밀번호를 확인하세요 (설정 파일 또는 DATABASE_URL).',
  DB_NOT_FOUND: '데이터베이스 이름을 확인하세요.',
  DB_PERMISSION: 'DB 사용자 권한(또는 SQLite 파일·폴더의 소유자)을 확인하세요.',
  DB_CORRUPT: 'SQLite 파일이 손상됐을 수 있습니다. 서버를 멈추고 백업에서 되돌리세요.',
};

// ── 백업 ───────────────────────────────────────────────────────

function sameDevice(a: string, b: string): boolean | null {
  try {
    return fs.statSync(a).dev === fs.statSync(b).dev;
  } catch {
    return null;
  }
}

// ── 모듈 ───────────────────────────────────────────────────────

async function moduleRows(
  services: AppServices,
  modulesDir: string,
  applied: Map<string, Set<string>>,
): Promise<ModuleStatusRow[]> {
  const registry = ModuleRegistry.getInstance();
  const loaded = new Set(registry.list().map((r) => r.name));
  const failures = new Map(registry.listFailures().map((f) => [f.name, f]));
  const deps = new Map(registry.listDependencyIssues().map((d) => [d.moduleName, d.missingDependencies]));

  const disabledCounts = new Map<string, number>();
  try {
    const rows = await services.db.query<{ module_name: string; n: unknown }>(
      'SELECT module_name, COUNT(*) AS n FROM user_modules WHERE enabled = $1 GROUP BY module_name',
      [false],
    );
    for (const r of rows) disabledCounts.set(r.module_name, Number(r.n));
  } catch {
    // 표가 없으면 0
  }

  const entries = await loadModulesFromDisk(modulesDir);
  const out: ModuleStatusRow[] = [];
  for (const entry of entries) {
    let name = entry.name;
    let displayName = entry.name;
    let version = '?';
    let enabled = false;
    try {
      const m = parseModuleJson(entry.manifestJson);
      name = m.name || entry.name;
      displayName = m.displayName || name;
      version = m.version;
      enabled = m.enabled;
    } catch {
      // 깨진 module.json — 실패 기록이 이유를 알려 줌
    }
    const failure = failures.get(name) ?? failures.get(entry.name) ?? null;
    const state: ModuleStatusRow['state'] = loaded.has(name)
      ? 'loaded'
      : failure
        ? 'failed'
        : !enabled
          ? 'disabled'
          : 'not_loaded';
    const files = sqlFiles(path.join(modulesDir, entry.name, 'backend', 'migrations'));
    const done = applied.get(name) ?? new Set<string>();
    out.push({
      name,
      folder: entry.name,
      displayName,
      version,
      enabled,
      state,
      failure: failure ? { stage: failure.stage, message: failure.message, at: failure.at } : null,
      missingDependencies: deps.get(name) ?? [],
      usersDisabled: disabledCounts.get(name) ?? 0,
      migrations: { applied: files.filter((f) => done.has(f)).length, total: files.length, pending: files.filter((f) => !done.has(f)) },
      dataFolderExists: /^[a-z0-9][a-z0-9_-]*$/i.test(name) && fs.existsSync(path.join(services.dataPaths.modulesDir, name)),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function tunnelBinaryInstalled(): Promise<boolean | null> {
  try {
    const mod = (await import('cloudflared')) as { bin?: string };
    return typeof mod.bin === 'string' ? fs.existsSync(mod.bin) : null;
  } catch {
    return false;
  }
}

function isWildcard(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

const GiB = 1024 ** 3;

// ── 보고서 만들기 ──────────────────────────────────────────────

export async function buildSystemStatus(services: AppServices, info: RuntimeInfoSource): Promise<SystemStatusReport> {
  const settings = getSettings();
  const env = info.runtimeDeps.env;
  const problems: Problem[] = [];
  const status = info.status();

  // 실행 환경
  const user = currentUser();
  const kind = detectRuntimeKind(env);
  const trust = settings.trustProxy.value === false ? 'off' : settings.trustProxy.value.join(', ');

  // 데이터 폴더
  const check = info.recheckDataDir();
  if (!check.writable) {
    const f = dataDirFailure(check, { user, runtime: kind });
    problems.push({ level: 'error', area: 'data', message: `${f.message} (${f.detail})`, hint: f.hint });
  }
  const disk = diskOf(settings.paths.root);
  if (disk && (disk.availableBytes < GiB || disk.availableBytes < disk.totalBytes * 0.05)) {
    problems.push({ level: 'warn', area: 'disk', message: '데이터 폴더가 있는 디스크의 남은 공간이 적습니다.', hint: '공간을 비우거나 더 큰 디스크로 옮기세요. 가득 차면 거래·영수증 저장과 DB 쓰기가 실패합니다.' });
  }
  const usage = await dataUsage(settings.paths.root);
  const legacy = settings.paths.legacyRetired ? [] : getLegacyData();
  if (legacy.length > 0) {
    problems.push({ level: 'warn', area: 'data', message: `예전 위치에 데이터 ${legacy.length}개가 있습니다 (읽기만 하는 중).`, hint: '서버를 멈추고 `pnpm fieldstack migrate-data --dry-run`으로 미리보기부터 하세요 (README "예전 버전에서 업데이트할 때").' });
  }

  // 실행 사용자·네트워크
  if (user.isRoot) {
    problems.push(
      kind.platform === 'railway'
        ? { level: 'info', area: 'runtime', message: 'root로 실행 중입니다 (Railway 볼륨이 root 소유라 RAILWAY_RUN_UID=0이 필요).' }
        : { level: 'warn', area: 'runtime', message: 'root로 실행 중입니다.', hint: '데이터 폴더 소유자를 일반 사용자로 맞추고 그 사용자로 실행하세요 (리눅스 직접 설치는 fieldstack 사용자, Docker 이미지는 node).' },
    );
  }
  if (settings.trustProxy.value !== false && isWildcard(settings.host.value) && kind.kind !== 'container') {
    problems.push({ level: 'warn', area: 'network', message: '모든 주소에서 받으면서 프록시 신뢰(trust proxy)가 켜져 있습니다.', hint: '같은 망의 다른 기기가 X-Forwarded-For로 접속 주소를 꾸밀 수 있습니다. 프록시를 거치는 연결만 받게 FIELDSTACK_HOST를 127.0.0.1로 두세요.' });
  }
  const nodeEnv = env['NODE_ENV'] ?? 'development';
  if (nodeEnv !== 'production') {
    problems.push({ level: 'info', area: 'app', message: `개발 모드(NODE_ENV=${nodeEnv})로 실행 중입니다.`, hint: '운영에서는 NODE_ENV=production과 JWT_SECRET·JWT_REFRESH_SECRET을 정하세요.' });
  }

  // DB
  const t0 = Date.now();
  const health = await info.dbHealth();
  const latencyMs = health.status === 'ok' ? Date.now() - t0 : null;
  if (health.status !== 'ok') {
    problems.push({
      level: 'error',
      area: 'db',
      message: `DB에 연결되지 않습니다 (${health.code ?? health.status}).`,
      hint: DB_HINTS[health.code ?? ''] ?? '서버 로그를 확인하세요. 다시 연결되면 저절로 정상으로 돌아옵니다.',
    });
  }
  const provider = settings.dbProvider.value;
  let serverVersion: string | null = null;
  const applied = new Map<string, Set<string>>();
  const lastApplied = new Map<string, string>();
  if (health.status === 'ok') {
    try {
      const rows =
        provider === 'sqlite'
          ? await services.db.query<{ v: string }>('SELECT sqlite_version() AS v')
          : await services.db.query<{ v: string }>('SHOW server_version');
      const r = rows[0] as Record<string, unknown> | undefined;
      serverVersion = r ? String(r['v'] ?? r['server_version'] ?? Object.values(r)[0] ?? '') || null : null;
    } catch {
      serverVersion = null;
    }
    try {
      const rows = await services.db.query<{ module: string; filename: string; applied_at: unknown }>(
        'SELECT module, filename, applied_at FROM _migrations',
      );
      for (const r of rows) {
        if (!applied.has(r.module)) applied.set(r.module, new Set());
        applied.get(r.module)!.add(r.filename);
        const at = r.applied_at instanceof Date ? r.applied_at.toISOString() : r.applied_at ? String(r.applied_at) : '';
        if (at && (lastApplied.get(r.module) ?? '') < at) lastApplied.set(r.module, at);
      }
    } catch {
      // 기록 표를 못 읽으면 비워 둠
    }
  }
  const coreFiles = sqlFiles(info.runtimeDeps.coreMigrationsDir);
  const coreDone = applied.get('core') ?? new Set<string>();
  const migrations: SystemStatusReport['db']['migrations'] = [
    {
      scope: 'core',
      applied: coreFiles.filter((f) => coreDone.has(f)).length,
      total: coreFiles.length,
      pending: health.status === 'ok' ? coreFiles.filter((f) => !coreDone.has(f)) : [],
      lastAppliedAt: lastApplied.get('core') ?? null,
    },
  ];
  if (health.status === 'ok' && migrations[0]!.pending.length > 0) {
    problems.push({ level: 'warn', area: 'db', message: `적용되지 않은 Core 마이그레이션 ${migrations[0]!.pending.length}개가 있습니다.`, hint: '서버를 다시 시작하면 적용합니다. 계속 남으면 서버 로그를 확인하세요.' });
  }

  // 모듈
  const modules = await moduleRows(services, info.runtimeDeps.modulesDir, applied);
  for (const m of modules) {
    migrations.push({
      scope: m.name,
      applied: m.migrations.applied,
      total: m.migrations.total,
      pending: m.migrations.pending,
      lastAppliedAt: lastApplied.get(m.name) ?? null,
    });
    if (m.state === 'failed' && m.failure) {
      problems.push({ level: 'warn', area: 'modules', message: `모듈 "${m.name}"을(를) 올리지 못했습니다: ${m.failure.message}`, hint: '모듈 파일·module.json·마이그레이션을 고친 뒤 모듈 레지스트리에서 "모듈 새로고침"을 누르거나 서버를 다시 시작하세요. 이 모듈의 데이터는 그대로입니다.' });
    }
    if (m.missingDependencies.length > 0) {
      problems.push({ level: 'warn', area: 'modules', message: `모듈 "${m.name}"에 필요한 모듈이 없습니다: ${m.missingDependencies.join(', ')}` });
    }
  }

  // 백업 (단계 12 — 앱 안 백업의 실제 기록)
  const bm = services.backups;
  const bset = bm.settings();
  const lastOk = bm.lastSuccess();
  const lastTry = bm.lastAttempt();
  const backupFolder = bm.backupDir;
  const recent = bm.list().slice(0, 5).map((b) => ({ name: b.name, modifiedAt: b.sidecar?.finishedAt ?? b.modifiedAt, sizeBytes: b.sizeBytes, verified: b.sidecar !== null, trigger: b.sidecar?.trigger ?? null }));
  const lastFailure = lastTry && lastTry.status === 'failed' && lastTry.error ? { finishedAt: lastTry.finishedAt, ...lastTry.error } : null;
  if (lastFailure) {
    problems.push({ level: 'error', area: 'backup', message: `마지막 백업이 실패했습니다: ${lastFailure.message}`, hint: `${lastFailure.hint} 관리자 → 백업에서 다시 시도하세요.` });
  }
  if (!bset.schedule.enabled) {
    problems.push({ level: 'warn', area: 'backup', message: '예약 백업이 꺼져 있습니다.', hint: '관리자 → 백업에서 예약을 켜세요.' });
  } else if (!lastOk || Date.now() - new Date(lastOk.finishedAt).getTime() > 2 * 86_400_000) {
    problems.push({ level: lastOk ? 'warn' : 'info', area: 'backup', message: lastOk ? '최근 2일 동안 성공한 백업이 없습니다.' : '아직 성공한 백업이 없습니다.', hint: '관리자 → 백업에서 "지금 백업"을 눌러 확인하세요.' });
  }
  fs.mkdirSync(backupFolder, { recursive: true, mode: 0o700 });
  const sameDisk = sameDevice(backupFolder, settings.paths.root);
  if (sameDisk) {
    problems.push({ level: 'info', area: 'backup', message: '백업이 데이터와 같은 디스크에 있습니다.', hint: '디스크가 고장 나면 백업도 함께 잃습니다. FIELDSTACK_BACKUP_DIR을 다른 디스크(외장·NAS 마운트)로 정하거나 백업 파일을 다른 곳에 복사해 두세요.' });
  }

  // 외부 API
  const items = await services.integrations.list().catch(() => [] as IntegrationStatus[]);
  for (const it of items) {
    if (it.state === 'error' || it.state === 'limited' || it.state === 'no_key' || it.state === 'key_unreadable') {
      const what = { error: '마지막 요청이 실패했습니다', limited: '요청 한도에 닿아 멈췄습니다', no_key: 'API 키가 없습니다', key_unreadable: '저장된 API 키를 읽지 못합니다' }[it.state];
      problems.push({ level: 'warn', area: 'integrations', message: `외부 연동 "${it.name}": ${what}.`, hint: '이 연동만 영향을 받고 앱의 나머지는 그대로입니다.' });
    }
  }

  // 저장소 (로컬·NAS·S3)
  let storageItems: BackendInfo[] = [];
  let storageError: string | null = null;
  if (health.status === 'ok') {
    try {
      // 끊긴 네트워크 공유가 오래 멈춰도 상태 화면은 늦지 않게: 5초 뒤에는 그때까지의 기록으로 보인다
      storageItems = await Promise.race([
        services.storage.statusForScreen(),
        new Promise<BackendInfo[]>((resolve) => setTimeout(() => resolve(services.storage.listBackends()), 5_000).unref()),
      ]);
    } catch {
      storageError = '저장소 상태를 읽지 못했습니다.';
    }
  }
  for (const b of storageItems) {
    if (b.state === 'error') {
      problems.push({
        level: b.isDefault || b.scopes.length > 0 || b.files > 0 ? 'error' : 'warn',
        area: 'storage',
        message: `저장소 "${b.name}"에 연결할 수 없습니다: ${b.lastError ?? '이유 모름'}`,
        hint: `이 저장소의 파일 열기·새 파일 저장만 실패합니다 (다른 저장소와 앱의 나머지는 그대로). ${b.kind === 'nas' ? 'NAS 마운트·네트워크를 확인한 뒤' : b.kind === 's3' ? '엔드포인트·키·버킷을 확인한 뒤' : '데이터 폴더 권한·공간을 확인한 뒤'} 관리자 → 저장소에서 "시험"을 누르거나 작업을 다시 시도하세요.`,
      });
    } else if (b.kind === 's3' && b.credentials && !b.credentials.readable && b.credentials.set) {
      problems.push({ level: 'warn', area: 'storage', message: `저장소 "${b.name}"의 저장된 접근 키를 읽지 못합니다.`, hint: 'secret.key 또는 FIELDSTACK_SECRET_KEY가 바뀌었을 수 있습니다. 관리자 → 저장소에서 키를 다시 넣으세요.' });
    }
  }

  // 터널·공유
  const tunnelStatus = tunnelManager.status;
  const tunnel = {
    running: tunnelStatus.running,
    mode: tunnelStatus.mode,
    hasToken: tunnelManager.getPublicConfig().hasToken,
    binaryInstalled: await tunnelBinaryInstalled(),
  };
  if (tunnel.running) {
    problems.push({ level: 'warn', area: 'network', message: 'Cloudflare 터널이 켜져 있어 인터넷에서 이 서버에 접속할 수 있습니다.', hint: '필요 없으면 터널 메뉴에서 끄세요.' });
  }
  let sharing = { enabled: false, domainConfigured: false };
  try {
    sharing = {
      enabled: await services.settings.getBoolean('shared_links_enabled', false),
      domainConfigured: services.sharedLink.isAvailable(),
    };
  } catch {
    // DB 오류면 기본값
  }

  const order: Record<ProblemLevel, number> = { error: 0, warn: 1, info: 2 };
  problems.sort((a, b) => order[a.level] - order[b.level]);
  const level = problems.some((p) => p.level === 'error') ? 'error' : problems.some((p) => p.level === 'warn') ? 'warn' : 'ok';

  return {
    generatedAt: new Date().toISOString(),
    summary: { level, problems },
    app: {
      version: readAppVersion(),
      release: readRelease(),
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      nodeEnv,
      startedAt: info.startedAt,
      uptimeSec: Math.round(process.uptime()),
      mode: status.state,
    },
    runtime: {
      kind,
      user,
      listen: info.listenInfo,
      host: { value: settings.host.value, source: SOURCE_LABEL[settings.host.source] ?? settings.host.source },
      port: { value: settings.port.value, source: SOURCE_LABEL[settings.port.source] ?? settings.port.source },
      trustProxy: { value: trust, source: SOURCE_LABEL[settings.trustProxy.source] ?? settings.trustProxy.source },
    },
    dataDir: {
      path: settings.paths.root,
      source: settings.paths.rootSource === 'env' ? '환경변수 FIELDSTACK_DATA_DIR' : '기본값 (사용자 홈의 .fieldstack)',
      writable: check.writable,
      problems: check.problems.map((p) => ({ ...p, text: describeWriteCode(p.code) })),
      checkedAt: check.checkedAt,
      disk,
      usage,
      legacyData: legacy.length,
    },
    db: {
      provider,
      health,
      latencyMs,
      location:
        provider === 'sqlite'
          ? { kind: 'sqlite', file: settings.sqlitePath.value, sizeBytes: fileSize(settings.sqlitePath.value) }
          : pgLocation(settings.databaseUrl.value),
      serverVersion,
      migrations,
    },
    backups: {
      feature: 'available',
      folder: backupFolder,
      folderSource: SOURCE_LABEL[settings.backupDir.source] ?? settings.backupDir.source,
      sameDiskAsData: sameDisk,
      disk: diskOf(backupFolder),
      schedule: { ...bset.schedule, nextRun: bm.nextRun() },
      retention: bset.retention,
      includeSecretKey: bset.includeSecretKey,
      running: bm.running,
      lastSuccess: lastOk ? { finishedAt: lastOk.finishedAt, file: lastOk.file, sizeBytes: lastOk.sizeBytes, files: lastOk.files } : null,
      lastFailure,
      recent,
      otherFolder: path.join(settings.paths.root, 'backups'),
      note: '백업에는 DB 전체와 모든 저장소(로컬·NAS·S3)의 첨부 내용이 들어갑니다. JWT 키·DB 비밀번호·secret.key(기본)는 들어가지 않으니 따로 보관하세요. 관리는 관리자 → 백업.',
    },
    modules,
    moduleNote:
      '모듈을 꺼도(module.json enabled:false 또는 사용자별 끄기) 표와 파일은 지우지 않습니다. 다시 켜면 그대로 보입니다. 모듈 데이터를 지우는 것은 완전 초기화뿐입니다.',
    integrations: {
      keySource: services.integrations.keySource,
      items,
      note: '요청 수는 Fieldstack이 센 값(UTC 날짜 기준)이며 제공자의 청구 수치와 다를 수 있습니다. 한도에 닿으면 그 연동만 멈추고, 이미 받아 둔 값(예: 저장된 환율)은 계속 쓸 수 있습니다.',
    },
    storage: {
      items: storageItems,
      error: storageError,
      note: '파일마다 저장한 저장소를 기억하므로 기본 저장소를 바꿔도 옛 파일은 원래 저장소에서 열립니다. 저장소에 연결하지 못하면 그 저장소를 쓰는 작업만 실패합니다. 관리·옮기기는 관리자 → 저장소.',
    },
    tunnel,
    sharing,
    settings: getSettingSources(),
  };
}
