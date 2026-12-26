import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── 데이터 루트 ──────────────────────────────────────────────
//
// 앱이 쓰는 영구 데이터(설치 상태·설정·업로드·SQLite·모듈 데이터)는 모두 데이터 루트 한 곳 아래에 둔다.
// 실행 폴더(저장소·배포본)와 분리되어 있으므로 실행 폴더를 지우고 다시 배치해도 데이터가 남는다.
//
//   <데이터 루트>/
//     installed.lock          설치 완료 표시
//     setup-state.json        설치 진행 기록 (설치가 끝나면 지움 — 중간에 끊긴 설치를 이어 가는 데 씀)
//     fieldstack.config.json  설정 파일 (설치 마법사가 DB 설정을 저장, 직접 고쳐도 됨)
//     tunnel.config.json      Cloudflare Tunnel 설정 (관리 화면에서 저장할 때만 생김)
//     secret.key              외부 API·S3 키를 DB에 암호화해 넣을 때 쓰는 키 (키를 처음 저장할 때 생김)
//                             앱 백업 묶음에는 기본으로 넣지 않음(백업 설정 includeSecretKey를 켤 때만, backup/service.ts)
//                             — 데이터 폴더와 함께 따로 안전하게 보관할 것. 잃으면 저장한 키만 다시 넣으면 됨
//     jwt.key                 로그인 토큰을 서명하는 키 (JWT_SECRET 환경변수가 없을 때 처음 시작하며 만듦)
//                             백업 규칙은 secret.key와 같음. 잃으면 모두 다시 로그인하면 됨
//     db/fieldstack.db        SQLite 기본 위치 (SQLite를 쓸 때만)
//     uploads/ledger/receipts 가계부 영수증
//     modules/<모듈 이름>/     모듈 데이터
//     legacy-migration.json   예전 위치에서 옮긴 기록 (이전 도구 migrate-data가 씀 — 있으면 예전 위치를 읽지 않음)
//     backups/                이전 도구의 백업·결과 기록
//
// 위치: 환경변수 FIELDSTACK_DATA_DIR > 기본값(사용자 홈의 .fieldstack).
// 설정 파일이 데이터 루트 안에 있으므로 데이터 루트 자체는 설정 파일로 바꿀 수 없다.

export const DATA_DIR_ENV = 'FIELDSTACK_DATA_DIR';
/** 이전 도구가 옮기기를 끝내면 데이터 루트에 남기는 기록 */
export const MIGRATION_MARKER_NAME = 'legacy-migration.json';
export const DEFAULT_DATA_DIR_NAME = '.fieldstack';

/** 예전 버전이 쓰던 프로젝트 루트: (src|dist)/config → apps/api → apps → 저장소 루트 */
export const LEGACY_PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

export interface LegacyPaths {
  /** 예전 installed.lock·fieldstack.config.json이 있던 곳 (저장소·배포본 루트) */
  projectRoot: string;
  /** 예전 상대 경로(영수증·SQLite 기본값·터널 설정)의 기준이던 실행 폴더 (process.cwd()) */
  workDir: string;
  lockFile: string;
  configFile: string;
  tunnelConfigFile: string;
  receiptsDir: string;
  sqliteFile: string;
}

export interface DataPaths {
  root: string;
  rootSource: 'env' | 'default';
  lockFile: string;
  setupStateFile: string;
  configFile: string;
  tunnelConfigFile: string;
  /** 외부 API 키 암호화 키 (ENCRYPTION_KEY가 없을 때) */
  secretKeyFile: string;
  /** 로그인 토큰 서명 키 (JWT_SECRET·JWT_REFRESH_SECRET이 없을 때) */
  jwtKeyFile: string;
  dbDir: string;
  defaultSqliteFile: string;
  uploadsDir: string;
  modulesDir: string;
  /** 이전 도구가 남긴 기록 (legacy-migration.json) */
  migrationMarkerFile: string;
  /**
   * 예전 위치 데이터를 이미 데이터 루트로 옮겼음 (이전 기록이 있음).
   * 그러면 예전 위치 파일을 더 읽지 않는다 — 원본은 남아 있어도, 예를 들어 완전 초기화 뒤에
   * 예전 installed.lock 때문에 "설치됨"으로 되살아나지 않게.
   */
  legacyRetired: boolean;
  legacy: LegacyPaths;
}

export interface ResolveDataPathsOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** 예전 installed.lock·fieldstack.config.json이 있던 폴더 (기본: 이 프로그램의 저장소·배포본 루트) */
  projectRoot?: string;
  /** 예전 상대 경로의 기준이던 실행 폴더 (기본: cwd) — 이전 도구가 다른 폴더의 예전 설치를 가리킬 때 */
  legacyWorkDir?: string;
  home?: string;
}

export function defaultDataDir(home: string = os.homedir()): string {
  return path.join(home, DEFAULT_DATA_DIR_NAME);
}

export function resolveDataPaths(opts: ResolveDataPathsOptions): DataPaths {
  const fromEnv = opts.env[DATA_DIR_ENV]?.trim();
  const root = fromEnv ? path.resolve(opts.cwd, fromEnv) : defaultDataDir(opts.home);
  const projectRoot = opts.projectRoot ?? LEGACY_PROJECT_ROOT;
  const workDir = path.resolve(opts.cwd, opts.legacyWorkDir ?? '.');

  return {
    root,
    rootSource: fromEnv ? 'env' : 'default',
    lockFile: path.join(root, 'installed.lock'),
    setupStateFile: path.join(root, 'setup-state.json'),
    configFile: path.join(root, 'fieldstack.config.json'),
    tunnelConfigFile: path.join(root, 'tunnel.config.json'),
    secretKeyFile: path.join(root, 'secret.key'),
    jwtKeyFile: path.join(root, 'jwt.key'),
    dbDir: path.join(root, 'db'),
    defaultSqliteFile: path.join(root, 'db', 'fieldstack.db'),
    uploadsDir: path.join(root, 'uploads'),
    modulesDir: path.join(root, 'modules'),
    migrationMarkerFile: path.join(root, MIGRATION_MARKER_NAME),
    legacyRetired: fs.existsSync(path.join(root, MIGRATION_MARKER_NAME)),
    legacy: legacyPathsFor(projectRoot, workDir),
  };
}

/** 예전 버전(3단계 이전)이 쓰던 위치 */
export function legacyPathsFor(projectRoot: string, workDir: string): LegacyPaths {
  return {
    projectRoot,
    workDir,
    lockFile: path.join(projectRoot, 'installed.lock'),
    configFile: path.join(projectRoot, 'fieldstack.config.json'),
    tunnelConfigFile: path.join(workDir, 'tunnel.config.json'),
    receiptsDir: path.join(workDir, 'data', 'ledger', 'receipts'),
    sqliteFile: path.join(workDir, 'data', 'database.db'),
  };
}

/** 모듈 하나의 데이터 폴더 (만들지는 않음) */
export function moduleDataDir(paths: DataPaths, moduleName: string): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(moduleName)) {
    throw new Error(`invalid module name for data dir: "${moduleName}"`);
  }
  return path.join(paths.modulesDir, moduleName);
}

export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/**
 * 읽을 파일을 고른다: 데이터 루트에 있으면 그것, 없고 예전 위치에만 있으면 예전 위치.
 * 예전 위치 파일은 읽기만 하고 옮기거나 지우지 않는다 (옮기는 것은 이전 도구 `fieldstack migrate-data`).
 */
export function pickReadable(
  current: string,
  legacy: string,
  legacyRetired = false,
): { path: string; location: 'data-dir' | 'legacy' } | null {
  if (fs.existsSync(current)) return { path: current, location: 'data-dir' };
  if (!legacyRetired && !samePath(current, legacy) && fs.existsSync(legacy)) {
    return { path: legacy, location: 'legacy' };
  }
  return null;
}

export interface LegacyFinding {
  kind: 'lock' | 'config' | 'tunnel-config' | 'receipts' | 'sqlite';
  path: string;
}

/**
 * 예전 위치에 남아 있는 데이터를 찾는다 (데이터 루트와 같은 위치면 제외).
 * 이미 옮긴 뒤(paths.legacyRetired)에도 원본 파일은 남아 있으므로 찾아서 돌려준다 — 시작 로그 안내용.
 */
export function findLegacyData(paths: DataPaths): LegacyFinding[] {
  const { legacy } = paths;
  const candidates: [LegacyFinding['kind'], string, string][] = [
    ['lock', legacy.lockFile, paths.lockFile],
    ['config', legacy.configFile, paths.configFile],
    ['tunnel-config', legacy.tunnelConfigFile, paths.tunnelConfigFile],
    ['receipts', legacy.receiptsDir, path.join(paths.uploadsDir, 'ledger', 'receipts')],
    ['sqlite', legacy.sqliteFile, paths.defaultSqliteFile],
  ];
  const found: LegacyFinding[] = [];
  for (const [kind, legacyPath, currentPath] of candidates) {
    if (samePath(legacyPath, currentPath) || !fs.existsSync(legacyPath)) continue;
    if (kind === 'receipts') {
      try {
        if (fs.readdirSync(legacyPath).length === 0) continue;
      } catch {
        continue;
      }
    }
    found.push({ kind, path: legacyPath });
  }
  return found;
}

/**
 * SQLite 파일 경로를 정한다.
 * - 절대 경로·':memory:'는 그대로
 * - 상대 경로는 데이터 루트 기준. 단, 데이터 루트에는 없고 예전 기준(실행 폴더)에만 파일이 있으면
 *   예전 파일을 그대로 쓴다 (기존 설치가 빈 DB로 새로 시작하지 않도록).
 * - 지정이 없으면 <데이터 루트>/db/fieldstack.db. 이 파일이 없고 예전 기본 파일
 *   (실행 폴더/data/database.db)이 있으면 예전 파일을 쓴다.
 * - allowLegacy: false면 예전 파일을 고르지 않는다 (설치 마법사가 새 DB를 만들 때).
 */
export function resolveSqlitePath(
  raw: string | undefined,
  paths: DataPaths,
  opts: { allowLegacy?: boolean } = {},
): { path: string; location: 'data-dir' | 'legacy' | 'custom' } {
  const allowLegacy = opts.allowLegacy ?? true;
  const value = raw?.trim();
  if (!value) {
    const picked = allowLegacy
      ? pickReadable(paths.defaultSqliteFile, paths.legacy.sqliteFile, paths.legacyRetired)
      : null;
    return picked ?? { path: paths.defaultSqliteFile, location: 'data-dir' };
  }
  if (value === ':memory:' || path.isAbsolute(value)) {
    return { path: value, location: 'custom' };
  }
  const current = path.resolve(paths.root, value);
  const legacy = path.resolve(paths.legacy.workDir, value);
  const picked = allowLegacy ? pickReadable(current, legacy, paths.legacyRetired) : null;
  return picked ?? { path: current, location: 'data-dir' };
}

/**
 * 파일을 임시 파일에 쓴 뒤 이름을 바꿔서, 쓰는 도중 꺼져도 반쯤 쓴 파일이 남지 않게 한다.
 * `mode`를 주면 그 권한으로 만든다 (예: 0o600 — 비밀번호가 들어가는 설정 파일은 소유자만 읽게).
 * Windows에서는 읽기 전용 여부 말고는 권한이 적용되지 않는다.
 */
export function writeFileAtomic(filePath: string, content: string, opts: { mode?: number } = {}): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf-8', ...(opts.mode !== undefined ? { mode: opts.mode } : {}) });
  // 같은 이름의 임시 파일이 이미 있었다면 writeFileSync의 mode가 적용되지 않으므로 한 번 더 맞춘다.
  if (opts.mode !== undefined) fs.chmodSync(tmp, opts.mode);
  fs.renameSync(tmp, filePath);
}

/** 비밀값(DB 비밀번호·터널 토큰)이 들어갈 수 있는 파일의 권한: 소유자만 읽고 쓰기 */
export const PRIVATE_FILE_MODE = 0o600;
