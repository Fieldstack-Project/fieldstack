import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { z } from 'zod';

import { DEFAULT_LANGUAGE, isValidTimezone, LANGUAGES } from '../user-prefs';
import {
  DATA_DIR_ENV,
  pickReadable,
  resolveDataPaths,
  resolveSqlitePath,
  type DataPaths,
} from './data-paths';
import {
  APP_URL_ENV,
  ENCRYPTION_KEY_ENV,
  envValue,
  legacyEnvNotices,
  renamedEnvValue,
  TRUST_PROXY_ENV,
} from './env-names';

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
export const DB_AUTO_SETUP_ENV = 'FIELDSTACK_DB_AUTO_SETUP';
export const BACKUP_DIR_ENV = 'FIELDSTACK_BACKUP_DIR';

export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'] as const;
export type LogLevelSetting = (typeof LOG_LEVELS)[number];
export type ServerLanguage = (typeof LANGUAGES)[number];

/** 로그인이 이어지는 시간 기본값 (마지막으로 쓴 때부터) */
export const DEFAULT_SESSION_DURATION = '24h';
export const DEFAULT_SESSION_DURATION_REMEMBER = '30d';
const MIN_SESSION_SECONDS = 5 * 60;
const MAX_SESSION_SECONDS = 365 * 24 * 3600;
/** JWT 비밀값의 가장 짧은 길이 */
export const MIN_JWT_SECRET_LENGTH = 32;

/** TRUST_PROXY=on 일 때 믿는 프록시 주소: 같은 컴퓨터·사설망 (Tailscale Serve·Docker 게시 포트·LAN 리버스 프록시) */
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
  /** 서버 시간대 (TZ). 로그 시각과, 시간대를 정하지 않은 예약 작업의 기준. undefined면 이 컴퓨터의 시간대 */
  timezone: Setting<string | undefined>;
  /** 서버 기본 언어 — 브라우저 언어가 지원 언어와 맞지 않을 때 */
  defaultLanguage: Setting<ServerLanguage>;
  logLevel: Setting<LogLevelSetting>;
  /** 밖에서 여는 주소 (공유 링크·초대 링크·패스키) */
  appUrl: Setting<string | undefined>;
  /** 다른 주소의 화면에서 API를 부르게 허용할 오리진(CORS). 보안 탭의 패스키 오리진이 비었을 때도 씀 */
  allowedOrigins: Setting<string[]>;
  /** http로 온 요청을 https로 돌려보내고 HSTS를 붙일지 */
  forceHttps: Setting<boolean>;
  /** 로그인이 이어지는 시간(초) — 마지막으로 쓴 때부터 */
  sessionDuration: Setting<number>;
  /** "로그인 상태 유지"를 켠 로그인이 이어지는 시간(초) */
  sessionDurationRemember: Setting<number>;
  /** 환경변수로 정한 JWT 비밀값 (없으면 데이터 폴더의 jwt.key — config/jwt-secrets.ts) */
  jwtSecret: Setting<string | undefined>;
  jwtRefreshSecret: Setting<string | undefined>;
  /** 시작 로그에 한 번 보일 안내 (예전 이름·무시한 값). 비밀값은 넣지 않는다 */
  notices: string[];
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

/** "30m"·"24h"·"30d" → 초. 형식이나 범위가 맞지 않으면 null */
export function parseDuration(raw: string): number | null {
  const m = /^(\d{1,6})\s*(m|h|d)$/i.exec(raw.trim());
  if (!m) return null;
  const unit = { m: 60, h: 3600, d: 86_400 }[m[2]!.toLowerCase() as 'm' | 'h' | 'd'];
  const seconds = Number(m[1]) * unit;
  return seconds >= MIN_SESSION_SECONDS && seconds <= MAX_SESSION_SECONDS ? seconds : null;
}

/** 초 → 사람이 읽는 짧은 표기 (parseDuration의 반대) */
export function formatDuration(seconds: number): string {
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  return `${Math.round(seconds / 60)}m`;
}

/** 쉼표로 적은 오리진 목록. 경로·`*`·http(s)가 아닌 값은 bad로 돌려준다 */
export function parseOrigins(raw: string): { origins: string[]; bad: string[] } {
  const origins = new Set<string>();
  const bad: string[] = [];
  for (const item of raw.split(',').map((x) => x.trim()).filter((x) => x !== '')) {
    let url: URL | null = null;
    try {
      url = new URL(item);
    } catch {
      url = null;
    }
    const plain = url !== null && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
    if (url && plain && (url.protocol === 'https:' || url.protocol === 'http:')) origins.add(url.origin);
    else bad.push(item);
  }
  return { origins: [...origins], bad };
}

export function loadSettings(opts: LoadSettingsOptions): Settings {
  const { env } = opts;
  const notices = legacyEnvNotices(env);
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
  const { value: trustEnv, name: trustName } = renamedEnvValue(env, TRUST_PROXY_ENV);
  const trustRaw: string | boolean | undefined = trustEnv ?? config?.server?.trustProxy;
  if (trustRaw !== undefined) {
    const parsed = parseTrustProxy(trustRaw);
    if (parsed.error) issues.push(`${trustEnv !== undefined ? trustName : 'server.trustProxy'}: ${parsed.error}`);
    trustProxy = {
      value: parsed.value,
      source: trustEnv !== undefined ? 'env' : 'file',
      envName: trustName,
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

  // ── 켜기 전 기본값 (환경변수만) ──
  const fromEnv = <T>(envName: string, value: T, set: boolean, secret = false): Setting<T> => ({
    value,
    source: set ? 'env' : 'default',
    envName,
    fileKey: null,
    ...(secret ? { secret } : {}),
  });

  // TZ·DEFAULT_LANGUAGE·LOG_LEVEL은 다른 프로그램도 쓰는 흔한 이름이라, 모르는 값이면 멈추지 않고 기본값으로 켠다
  const tzEnv = envValue(env, 'TZ')?.trim();
  if (tzEnv !== undefined && !isValidTimezone(tzEnv)) {
    notices.push(`TZ="${tzEnv}"는 알 수 없는 시간대입니다. Asia/Seoul 같은 이름으로 적어 주세요 (로그 시각이 UTC로 나올 수 있음).`);
  }
  const timezone = fromEnv<string | undefined>('TZ', tzEnv !== undefined && isValidTimezone(tzEnv) ? tzEnv : undefined, tzEnv !== undefined);

  const langEnv = envValue(env, 'DEFAULT_LANGUAGE')?.trim();
  const lang = LANGUAGES.find((l) => l === langEnv?.toLowerCase().split(/[-_]/)[0]);
  if (langEnv !== undefined && !lang) {
    notices.push(`DEFAULT_LANGUAGE="${langEnv}"는 지원하지 않는 언어라 ${DEFAULT_LANGUAGE}를 씁니다 (${LANGUAGES.join(', ')} 중 하나).`);
  }
  const defaultLanguage = fromEnv<ServerLanguage>('DEFAULT_LANGUAGE', lang ?? DEFAULT_LANGUAGE, lang !== undefined);

  const levelEnv = envValue(env, 'LOG_LEVEL')?.trim();
  const level = LOG_LEVELS.find((l) => l === levelEnv?.toLowerCase());
  if (levelEnv !== undefined && !level) {
    notices.push(`LOG_LEVEL="${levelEnv}"는 알 수 없는 값이라 info를 씁니다 (${LOG_LEVELS.join(', ')} 중 하나).`);
  }
  const logLevel = fromEnv<LogLevelSetting>('LOG_LEVEL', level ?? 'info', level !== undefined);

  const { value: appUrlRaw, name: appUrlName } = renamedEnvValue(env, APP_URL_ENV);
  let appUrlValue: string | undefined;
  if (appUrlRaw !== undefined) {
    try {
      const url = new URL(appUrlRaw.trim());
      appUrlValue = appUrlRaw.trim();
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        notices.push(`${appUrlName}: http:// 나 https:// 로 시작하는 주소가 아닙니다. 공유 링크와 패스키가 되지 않을 수 있습니다.`);
      }
    } catch {
      issues.push(`${appUrlName}: 주소 형식이 아닙니다 — https://fieldstack.example.com 처럼 적어 주세요`);
    }
  }
  const appUrl = fromEnv<string | undefined>(appUrlName, appUrlValue, appUrlRaw !== undefined);

  const originsEnv = envValue(env, 'ALLOWED_ORIGINS');
  const parsedOrigins = parseOrigins(originsEnv ?? '');
  if (parsedOrigins.bad.length > 0) {
    issues.push(
      `ALLOWED_ORIGINS: ${parsedOrigins.bad.map((x) => `"${x}"`).join(', ')} — https://app.example.com 처럼 경로 없는 주소를 쉼표로 적어 주세요 (*는 받지 않음)`,
    );
  }
  const allowedOrigins = fromEnv('ALLOWED_ORIGINS', parsedOrigins.origins, originsEnv !== undefined);

  const httpsEnv = envValue(env, 'FORCE_HTTPS');
  const httpsValue = httpsEnv?.trim().toLowerCase() ?? '';
  if (httpsEnv !== undefined && !OFF_VALUES.has(httpsValue) && !ON_VALUES.has(httpsValue)) {
    issues.push(`FORCE_HTTPS: "${httpsEnv}" — on 또는 off여야 합니다`);
  }
  const forceHttps = fromEnv('FORCE_HTTPS', ON_VALUES.has(httpsValue), httpsEnv !== undefined);
  if (forceHttps.value && trustProxy.value === false) {
    // 이 서버는 http만 받으므로, https로 왔는지는 앞의 프록시가 알려 줘야 안다. 믿지 않으면 끝없이 돌려보내게 된다
    issues.push('FORCE_HTTPS=on이면 TRUST_PROXY도 정해야 합니다 (https로 왔는지는 앞의 프록시만 알려 줄 수 있음)');
  }

  const duration = (name: string, fallback: string): Setting<number> => {
    const raw = envValue(env, name);
    const seconds = parseDuration(raw ?? fallback);
    if (seconds === null) issues.push(`${name}: "${raw}" — 30m, 24h, 30d처럼 적어 주세요 (5m~365d)`);
    return fromEnv(name, seconds ?? parseDuration(fallback)!, raw !== undefined);
  };
  const sessionDuration = duration('SESSION_DURATION', DEFAULT_SESSION_DURATION);
  const sessionDurationRemember = duration('SESSION_DURATION_REMEMBER', DEFAULT_SESSION_DURATION_REMEMBER);

  // 짧은 JWT 비밀값은 여기서 멈추지 않는다 — 설치 화면·서버 상태 화면이 이유를 보여 준다 (setup/secret-check.ts)
  const jwt = (name: string) => {
    const value = envValue(env, name);
    return fromEnv<string | undefined>(name, value, value !== undefined, true);
  };

  if (issues.length > 0) throw new SettingsError(issues);

  return {
    timezone,
    defaultLanguage,
    logLevel,
    appUrl,
    allowedOrigins,
    forceHttps,
    sessionDuration,
    sessionDurationRemember,
    jwtSecret: jwt('JWT_SECRET'),
    jwtRefreshSecret: jwt('JWT_REFRESH_SECRET'),
    notices,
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
  env['LOG_LEVEL'] = settings.logLevel.value;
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

function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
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
  const encryptionKey = renamedEnvValue(originalEnv, ENCRYPTION_KEY_ENV);
  const jwtShown = (s: Setting<string | undefined>) => (s.value === undefined ? '(없음 — 데이터 폴더의 jwt.key 사용)' : '(설정됨)');
  rows.push(
    envOnly(originalEnv, 'NODE_ENV', 'development'),
    row('TZ', settings.timezone, settings.timezone.value ?? `${systemTimezone()} (이 컴퓨터의 시간대)`),
    row('DEFAULT_LANGUAGE', settings.defaultLanguage, settings.defaultLanguage.value),
    row('LOG_LEVEL', settings.logLevel, settings.logLevel.value),
    row('APP_URL', settings.appUrl, settings.appUrl.value ?? '(없음)'),
    row('ALLOWED_ORIGINS', settings.allowedOrigins, settings.allowedOrigins.value.join(', ') || '(없음)'),
    row('FORCE_HTTPS', settings.forceHttps, settings.forceHttps.value ? 'on' : 'off'),
    row('SESSION_DURATION', settings.sessionDuration, formatDuration(settings.sessionDuration.value)),
    row('SESSION_DURATION_REMEMBER', settings.sessionDurationRemember, formatDuration(settings.sessionDurationRemember.value)),
    {
      ...envOnly(originalEnv, encryptionKey.name, '(없음 — 데이터 폴더의 secret.key 사용)', true),
      key: ENCRYPTION_KEY_ENV,
    },
    row('JWT_SECRET', settings.jwtSecret, jwtShown(settings.jwtSecret)),
    row('JWT_REFRESH_SECRET', settings.jwtRefreshSecret, jwtShown(settings.jwtRefreshSecret)),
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
const APPLIED_ENV_KEYS = [DATA_DIR_ENV, HOST_ENV, 'PORT', 'DB_PROVIDER', 'DATABASE_URL', 'SQLITE_PATH', 'LOG_LEVEL'];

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
