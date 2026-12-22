import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { z } from 'zod';

import {
  DATA_DIR_ENV,
  pickReadable,
  resolveDataPaths,
  resolveSqlitePath,
  type DataPaths,
} from './data-paths';

// ── 설정 모듈 ────────────────────────────────────────────────
//
// 서버 설정은 여기 한 곳에서 읽는다. 우선순위: 환경변수 > 설정 파일 > 기본값.
// 이 값들은 웹 화면에서 바꿀 수 없으므로, 값마다 어디서 왔는지(source)를 함께 기록해
// 시작 로그와 관리자 API(GET /admin/settings/sources)에서 보여 준다.

export type SettingSource = 'env' | 'file' | 'default';

export interface Setting<T> {
  value: T;
  source: SettingSource;
  /** 이 값을 바꾸는 환경변수 이름 */
  envName: string;
  /** 설정 파일에서의 위치 (설정 파일로 못 바꾸는 값이면 null) */
  fileKey: string | null;
  /** 로그·API에 값을 그대로 보이면 안 되는 값 */
  secret?: boolean;
}

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 3000;
export const HOST_ENV = 'FIELDSTACK_HOST';
export const TRUST_PROXY_ENV = 'FIELDSTACK_TRUST_PROXY';
export const DB_AUTO_SETUP_ENV = 'FIELDSTACK_DB_AUTO_SETUP';
export const BACKUP_DIR_ENV = 'FIELDSTACK_BACKUP_DIR';

/** FIELDSTACK_TRUST_PROXY=on 일 때 믿는 프록시 주소: 같은 컴퓨터·사설망 (Tailscale Serve·Docker 게시 포트·LAN 리버스 프록시) */
export const TRUST_PROXY_ON_PRESET = ['loopback', 'linklocal', 'uniquelocal'] as const;
const TRUST_PROXY_NAMES = new Set(['loopback', 'linklocal', 'uniquelocal']);

// 설정 파일 형식. 모르는 키는 무시하고 남겨 둔다(쓸 때도 보존).
const FileConfigSchema = z.looseObject({
  db: z
    .looseObject({
      provider: z.enum(['postgres', 'sqlite']).optional(),
      url: z.string().optional(),
      sqlitePath: z.string().optional(),
    })
    .optional(),
  server: z
    .looseObject({
      host: z.string().trim().min(1).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      trustProxy: z.union([z.boolean(), z.string()]).optional(),
    })
    .optional(),
  backup: z
    .looseObject({
      dir: z.string().trim().min(1).optional(),
    })
    .optional(),
  installedAt: z.string().optional(),
  installId: z.string().optional(),
});

export type FileConfig = z.infer<typeof FileConfigSchema>;

const HostSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\s/]+$/, '주소에 공백이나 /를 넣을 수 없습니다');
const PortSchema = z.coerce.number().int().min(1).max(65535);

export interface ConfigFileInfo {
  /** 읽은 설정 파일 경로 (없으면 null) */
  path: string | null;
  location: 'data-dir' | 'legacy' | null;
  /** 파일은 있지만 읽지 못했을 때의 이유 */
  error?: string;
}

export interface Settings {
  paths: DataPaths;
  configFile: ConfigFileInfo;
  dataDir: Setting<string>;
  host: Setting<string>;
  port: Setting<number>;
  dbProvider: Setting<'postgres' | 'sqlite'>;
  databaseUrl: Setting<string | undefined>;
  /** 실제로 열 SQLite 파일의 절대 경로 */
  sqlitePath: Setting<string>;
  sqliteLocation: 'data-dir' | 'legacy' | 'custom';
  /**
   * 리버스 프록시(Tailscale Serve 등) 뒤에서 X-Forwarded-For의 실제 접속 주소를 믿을지.
   * false면 믿지 않음(기본). 목록이면 그 주소에서 온 연결의 X-Forwarded-For만 믿는다(Express 'trust proxy').
   */
  trustProxy: Setting<false | string[]>;
  /** 설치 마법사가 DB를 직접 띄우는 기능(docker run·systemctl·sudo). 컨테이너 이미지에서는 끔. */
  dbAutoSetup: Setting<boolean>;
  /** 앱 안 백업(단계 12)을 둘 폴더 (기본: <데이터 루트>/backups/app). 다른 디스크를 가리키는 것이 좋다. */
  backupDir: Setting<string>;
}

export class SettingsError extends Error {
  constructor(public readonly issues: string[]) {
    super(`잘못된 설정: ${issues.join('; ')}`);
    this.name = 'SettingsError';
  }
}

export interface LoadSettingsOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  projectRoot?: string;
  legacyWorkDir?: string;
  home?: string;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  return v !== undefined && v.trim() !== '' ? v : undefined;
}

/** 설정 파일 하나를 읽고 형식을 검사한다. */
export function parseConfigFile(filePath: string): { config: FileConfig | null; error?: string } {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const parsed = FileConfigSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        config: null,
        error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '),
      };
    }
    return { config: parsed.data };
  } catch (err) {
    return { config: null, error: (err as Error).message };
  }
}

/** 설정 파일을 읽는다. 데이터 루트에 없으면 예전 위치(저장소 루트)의 파일을 읽기만 한다. */
export function readConfigFile(paths: DataPaths): { info: ConfigFileInfo; config: FileConfig | null } {
  const picked = pickReadable(paths.configFile, paths.legacy.configFile, paths.legacyRetired);
  if (!picked) return { info: { path: null, location: null }, config: null };
  const { config, error } = parseConfigFile(picked.path);
  return { info: error ? { ...picked, error } : picked, config };
}

const OFF_VALUES = new Set(['', 'off', 'false', '0', 'no']);
const ON_VALUES = new Set(['on', 'true', '1', 'yes']);

/** CIDR(예: 172.16.0.0/12)인지 */
function isCidr(value: string): boolean {
  const [addr, bits, extra] = value.split('/');
  if (extra !== undefined || !addr || bits === undefined || !/^\d{1,3}$/.test(bits)) return false;
  const version = net.isIP(addr);
  if (version === 0) return false;
  return Number(bits) <= (version === 4 ? 32 : 128);
}

/**
 * trust proxy 값 읽기.
 *   off·false·0 (기본) → false
 *   on·true·1           → 같은 컴퓨터·사설망 주소 (loopback, linklocal, uniquelocal)
 *   주소 목록            → "127.0.0.1, 172.16.0.0/12, loopback" 처럼 IP·CIDR·이름을 쉼표로
 * 몇 단계(숫자)만 믿는 방식은 받지 않는다 — 프록시를 거치지 않은 연결도 주소를 꾸밀 수 있어서.
 */
export function parseTrustProxy(raw: string | boolean): { value: false | string[]; error?: string } {
  if (typeof raw === 'boolean') return { value: raw ? [...TRUST_PROXY_ON_PRESET] : false };
  const v = raw.trim().toLowerCase();
  if (OFF_VALUES.has(v)) return { value: false };
  if (ON_VALUES.has(v)) return { value: [...TRUST_PROXY_ON_PRESET] };
  const items = raw
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '');
  const bad = items.filter((x) => !TRUST_PROXY_NAMES.has(x.toLowerCase()) && net.isIP(x) === 0 && !isCidr(x));
  if (bad.length > 0 || items.length === 0) {
    return {
      value: false,
      error: `"${raw}" — off, on, 또는 IP·CIDR·loopback·linklocal·uniquelocal을 쉼표로 적어 주세요 (숫자 단계는 받지 않음)`,
    };
  }
  return { value: items.map((x) => (TRUST_PROXY_NAMES.has(x.toLowerCase()) ? x.toLowerCase() : x)) };
}

export function loadSettings(opts: LoadSettingsOptions): Settings {
  const { env } = opts;
  const paths = resolveDataPaths(opts);
  const { info: configFile, config } = readConfigFile(paths);
  const issues: string[] = [];

  // host
  let host: Setting<string>;
  const hostEnv = envValue(env, HOST_ENV);
  const hostRaw = hostEnv ?? config?.server?.host;
  if (hostRaw !== undefined) {
    const parsed = HostSchema.safeParse(hostRaw);
    if (!parsed.success) issues.push(`${HOST_ENV}: "${hostRaw}" — ${parsed.error.issues[0]?.message}`);
    host = {
      value: parsed.success ? parsed.data : DEFAULT_HOST,
      source: hostEnv !== undefined ? 'env' : 'file',
      envName: HOST_ENV,
      fileKey: 'server.host',
    };
  } else {
    host = { value: DEFAULT_HOST, source: 'default', envName: HOST_ENV, fileKey: 'server.host' };
  }

  // port
  let port: Setting<number>;
  const portEnv = envValue(env, 'PORT');
  const portRaw: unknown = portEnv ?? config?.server?.port;
  if (portRaw !== undefined) {
    const parsed = PortSchema.safeParse(portRaw);
    if (!parsed.success) issues.push(`PORT: "${String(portRaw)}" — 1~65535 사이 숫자여야 합니다`);
    port = {
      value: parsed.success ? parsed.data : DEFAULT_PORT,
      source: portEnv !== undefined ? 'env' : 'file',
      envName: 'PORT',
      fileKey: 'server.port',
    };
  } else {
    port = { value: DEFAULT_PORT, source: 'default', envName: 'PORT', fileKey: 'server.port' };
  }

  // DB
  const providerEnv = envValue(env, 'DB_PROVIDER');
  let dbProvider: Setting<'postgres' | 'sqlite'>;
  if (providerEnv !== undefined) {
    if (providerEnv !== 'postgres' && providerEnv !== 'sqlite') {
      issues.push(`DB_PROVIDER: "${providerEnv}" — postgres 또는 sqlite여야 합니다`);
    }
    dbProvider = {
      value: providerEnv === 'sqlite' ? 'sqlite' : 'postgres',
      source: 'env',
      envName: 'DB_PROVIDER',
      fileKey: 'db.provider',
    };
  } else if (config?.db?.provider) {
    dbProvider = { value: config.db.provider, source: 'file', envName: 'DB_PROVIDER', fileKey: 'db.provider' };
  } else {
    dbProvider = { value: 'postgres', source: 'default', envName: 'DB_PROVIDER', fileKey: 'db.provider' };
  }

  const urlEnv = envValue(env, 'DATABASE_URL');
  const urlFile = config?.db?.url?.trim() ? config.db.url : undefined;
  const databaseUrl: Setting<string | undefined> = {
    value: urlEnv ?? urlFile,
    source: urlEnv !== undefined ? 'env' : urlFile !== undefined ? 'file' : 'default',
    envName: 'DATABASE_URL',
    fileKey: 'db.url',
    secret: true,
  };

  const sqliteEnv = envValue(env, 'SQLITE_PATH');
  const sqliteFile = config?.db?.sqlitePath?.trim() ? config.db.sqlitePath : undefined;
  const sqliteResolved = resolveSqlitePath(sqliteEnv ?? sqliteFile, paths);
  const sqlitePath: Setting<string> = {
    value: sqliteResolved.path,
    source: sqliteEnv !== undefined ? 'env' : sqliteFile !== undefined ? 'file' : 'default',
    envName: 'SQLITE_PATH',
    fileKey: 'db.sqlitePath',
  };

  // trust proxy
  let trustProxy: Setting<false | string[]>;
  const trustEnv = envValue(env, TRUST_PROXY_ENV);
  const trustRaw: string | boolean | undefined = trustEnv ?? config?.server?.trustProxy;
  if (trustRaw !== undefined) {
    const parsed = parseTrustProxy(trustRaw);
    if (parsed.error) issues.push(`${TRUST_PROXY_ENV}: ${parsed.error}`);
    trustProxy = {
      value: parsed.value,
      source: trustEnv !== undefined ? 'env' : 'file',
      envName: TRUST_PROXY_ENV,
      fileKey: 'server.trustProxy',
    };
  } else {
    trustProxy = { value: false, source: 'default', envName: TRUST_PROXY_ENV, fileKey: 'server.trustProxy' };
  }

  // 설치 마법사의 DB 자동 준비 (환경변수만 — 이미지가 정함)
  let dbAutoSetup: Setting<boolean>;
  const autoEnv = envValue(env, DB_AUTO_SETUP_ENV);
  if (autoEnv !== undefined) {
    const v = autoEnv.trim().toLowerCase();
    if (!OFF_VALUES.has(v) && !ON_VALUES.has(v)) issues.push(`${DB_AUTO_SETUP_ENV}: "${autoEnv}" — on 또는 off여야 합니다`);
    dbAutoSetup = { value: !OFF_VALUES.has(v), source: 'env', envName: DB_AUTO_SETUP_ENV, fileKey: null };
  } else {
    dbAutoSetup = { value: true, source: 'default', envName: DB_AUTO_SETUP_ENV, fileKey: null };
  }

  // 백업 폴더
  const backupEnv = envValue(env, BACKUP_DIR_ENV);
  const backupFile = config?.backup?.dir;
  const backupRaw = backupEnv ?? backupFile;
  let backupDir: Setting<string>;
  if (backupRaw !== undefined) {
    if (!path.isAbsolute(backupRaw.trim())) {
      issues.push(`${BACKUP_DIR_ENV}: "${backupRaw}" — 절대 경로여야 합니다`);
    }
    backupDir = {
      value: path.resolve(backupRaw.trim()),
      source: backupEnv !== undefined ? 'env' : 'file',
      envName: BACKUP_DIR_ENV,
      fileKey: 'backup.dir',
    };
  } else {
    backupDir = { value: path.join(paths.root, 'backups', 'app'), source: 'default', envName: BACKUP_DIR_ENV, fileKey: 'backup.dir' };
  }

  if (issues.length > 0) throw new SettingsError(issues);

  return {
    paths,
    configFile,
    dataDir: { value: paths.root, source: paths.rootSource, envName: DATA_DIR_ENV, fileKey: null },
    host,
    port,
    dbProvider,
    databaseUrl,
    sqlitePath,
    sqliteLocation: sqliteResolved.location,
    trustProxy,
    dbAutoSetup,
    backupDir,
  };
}

/**
 * core 패키지(getDb 등)는 process.env를 읽으므로, 정해진 값을 process.env에 넣어 준다.
 * 이 함수가 설정 파일 값을 process.env로 옮기는 유일한 곳이다.
 */
export function applySettingsToEnv(settings: Settings, env: NodeJS.ProcessEnv = process.env): void {
  env[DATA_DIR_ENV] = settings.paths.root;
  env[HOST_ENV] = settings.host.value;
  env['PORT'] = String(settings.port.value);
  env['DB_PROVIDER'] = settings.dbProvider.value;
  if (settings.databaseUrl.value !== undefined) env['DATABASE_URL'] = settings.databaseUrl.value;
  env['SQLITE_PATH'] = settings.sqlitePath.value;
}

// ── 출처 보기 (시작 로그·관리자 API) ─────────────────────────

export interface SettingSourceRow {
  key: string;
  envName: string;
  fileKey: string | null;
  value: string;
  source: SettingSource;
}

/** 비밀값 가리기: postgres://user:pass@host/db → postgres://user:***@host/db */
export function maskSecret(value: string): string {
  try {
    const u = new URL(value);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '***';
  }
}

function envOnly(env: NodeJS.ProcessEnv, name: string, fallback: string, secret = false): SettingSourceRow {
  const v = envValue(env, name);
  return {
    key: name,
    envName: name,
    fileKey: null,
    value: v === undefined ? fallback : secret ? '(설정됨)' : v,
    source: v === undefined ? 'default' : 'env',
  };
}

/**
 * 웹에서 바꿀 수 없는 서버 설정과 그 출처. 비밀값은 가린다.
 * `env`는 설정 파일 값이 들어가기 전의 환경변수여야 출처가 정확하다.
 */
export function describeSettings(settings: Settings, originalEnv: NodeJS.ProcessEnv): SettingSourceRow[] {
  const row = <T>(key: string, s: Setting<T>, shown: string): SettingSourceRow => ({
    key,
    envName: s.envName,
    fileKey: s.fileKey,
    value: shown,
    source: s.source,
  });
  const rows: SettingSourceRow[] = [
    row('dataDir', settings.dataDir, settings.dataDir.value),
    row('host', settings.host, settings.host.value),
    row('port', settings.port, String(settings.port.value)),
    row('dbProvider', settings.dbProvider, settings.dbProvider.value),
  ];
  if (settings.dbProvider.value === 'postgres') {
    const url = settings.databaseUrl.value;
    rows.push(row('databaseUrl', settings.databaseUrl, url === undefined ? '(없음)' : maskSecret(url)));
  } else {
    rows.push(row('sqlitePath', settings.sqlitePath, settings.sqlitePath.value));
  }
  rows.push(
    row('trustProxy', settings.trustProxy, settings.trustProxy.value === false ? 'off' : settings.trustProxy.value.join(', ')),
    row('dbAutoSetup', settings.dbAutoSetup, settings.dbAutoSetup.value ? 'on' : 'off'),
    row('backupDir', settings.backupDir, settings.backupDir.value),
  );
  rows.push(
    envOnly(originalEnv, 'NODE_ENV', 'development'),
    envOnly(originalEnv, 'JWT_SECRET', '(없음 — 개발용 기본값 사용)', true),
    envOnly(originalEnv, 'JWT_REFRESH_SECRET', '(없음 — 개발용 기본값 사용)', true),
    envOnly(originalEnv, 'FIELDSTACK_SECRET_KEY', '(없음 — 데이터 폴더의 secret.key 사용)', true),
    envOnly(originalEnv, 'PUBLIC_URL', '(없음)'),
    envOnly(originalEnv, 'TOTP_ISSUER', 'Fieldstack'),
  );
  return rows;
}

// ── 실행 중 설정 (index.ts가 시작할 때 한 번 정함) ────────────

let current: {
  settings: Settings;
  originalEnv: NodeJS.ProcessEnv;
  opts?: LoadSettingsOptions;
} | null = null;

/** applySettingsToEnv가 process.env에 써 넣는 이름들 (다시 읽을 때 원래 값으로 되돌림) */
const APPLIED_ENV_KEYS = [DATA_DIR_ENV, HOST_ENV, 'PORT', 'DB_PROVIDER', 'DATABASE_URL', 'SQLITE_PATH'];

/** 시작할 때 한 번 호출한다. 설정을 읽고 process.env에 반영한다. */
export function initSettings(
  opts: LoadSettingsOptions = { env: process.env, cwd: process.cwd() },
): Settings {
  const originalEnv = { ...opts.env };
  const settings = loadSettings(opts);
  applySettingsToEnv(settings, opts.env);
  current = { settings, originalEnv, opts };
  return settings;
}

/**
 * 설정 파일을 다시 읽는다 (설치 마법사가 DB 설정을 쓴 뒤·완전 초기화 뒤, 재시작 없이 모드를 바꿀 때).
 * 시작할 때 설정 파일 값을 process.env에 넣어 두었으므로, 먼저 그 이름들을 시작 전 값으로 되돌린 뒤 읽는다.
 * (그러지 않으면 예전 설정 파일 값이 "환경변수"로 보여 새 설정 파일보다 앞선다.)
 * 듣는 주소·포트는 이미 서버가 듣고 있으므로 바뀌어도 다시 시작해야 적용된다.
 */
export function reloadSettings(): Settings {
  if (!current?.opts) return initSettings();
  const { opts, originalEnv } = current;
  for (const key of APPLIED_ENV_KEYS) {
    const original = originalEnv[key];
    if (original === undefined) delete opts.env[key];
    else opts.env[key] = original;
  }
  const settings = loadSettings(opts);
  applySettingsToEnv(settings, opts.env);
  current = { settings, originalEnv, opts };
  return settings;
}

/** 실행 중 설정. initSettings 전이면 지금 환경으로 읽는다(테스트·CLI용). */
export function getSettings(): Settings {
  if (!current) {
    current = { settings: loadSettings({ env: process.env, cwd: process.cwd() }), originalEnv: { ...process.env } };
  }
  return current.settings;
}

export function getSettingSources(): SettingSourceRow[] {
  const settings = getSettings();
  return describeSettings(settings, current?.originalEnv ?? process.env);
}

/** 테스트에서 설정 캐시 비우기 */
export function resetSettingsForTest(): void {
  current = null;
}
