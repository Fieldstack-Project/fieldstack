import fs from 'node:fs';
import path from 'node:path';

import cors from 'cors';
import express from 'express';

import type {
  AdminPinServiceImpl,
  DbProvider,
  JwtSessionManagerImpl,
  SharedLinkService,
  SystemSettingsService,
  TotpServiceImpl,
  UserAuthService,
} from '@fieldstack/core' with { "resolution-mode": "import" };

import type { SharedLinkRenderer } from '@fieldstack/core' with { "resolution-mode": "import" };

import { activeAudit, AuditLogService, setActiveAudit } from './audit/service';
import { BackupManager } from './backup/manager';
import { restoreTargetFromSettings } from './backup/target';
import type { DataPaths } from './config/data-paths';
import { parseEnv } from './config/env';
import { resolveJwtSecrets } from './config/jwt-secrets';
import { getSettings } from './config/settings';
import { errorHandler } from './middleware/error';
import { forceHttps } from './middleware/force-https';
import { requestLogger } from './middleware/logger';
import { EventBus } from './event-bus';
import { FRANKFURTER_INTEGRATION } from './exchange-rate/frankfurter';
import { ExchangeRateService } from './exchange-rate/rates';
import { readPrefs } from './user-prefs';
import { SecretBox } from './integrations/secret-box';
import { IntegrationService } from './integrations/service';
import { ModuleRegistry } from './module-registry';
import { notifyBackupHistory, registerCoreEvents, syncBackupFailures } from './notifications/core-events';
import { NotificationService } from './notifications/service';
import { resolveModulesDir } from './modules-dir';
import { Scheduler } from './plugins/scheduler/index';
import { ServiceRegistry } from './service-registry';
import { createAdminRouter, type AdminHooks } from './routes/admin';
import { createAuthRouter } from './routes/auth';
import { createCoreRouter } from './routes/core';
import { createNotificationsRouter } from './routes/notifications';
import { createInviteRouter } from './routes/invites';
import { createOidcRouter } from './routes/oidc';
import { createPasskeyRouter } from './routes/passkeys';
import {
  createHealthRouter,
  createSetupStatusHandler,
  type StatusSource,
} from './routes/health';
import { createPublicRouter } from './routes/public';
import { createSetupRouter, type SetupRouterDeps } from './routes/setup';
import { createShareRouter } from './routes/share';
import { AttemptLimiter } from './security/attempt-limiter';
import { AuthPolicyService, savedPasskeySite } from './security/auth-policy';
import { InviteLinkService } from './security/invite-links';
import { LoginGuard } from './security/login-guard';
import { createMfaGate } from './security/mfa-gate';
import { OidcService } from './security/oidc';
import { OidcFlowService } from './security/oidc-flow';
import { PasskeyService } from './security/passkeys';
import { PinGrantStore } from './security/pin-step-up';
import { StorageMoveService } from './storage/move';
import { StorageService } from './storage/service';

// ── App 팩토리 ────────────────────────────────────────────────
//
// 서버는 한 포트에서 모드에 따라 아래 앱 중 하나로 요청을 넘긴다 (runtime.ts).
//   - 설치 모드:      createSetupApp      — 설치 마법사 API + 웹 화면
//   - 시작 중·오류:   createNotReadyApp   — 상태 API + 웹 화면 (그 밖의 API는 503)
//   - 앱 모드:        createAppWithPublicRouter — 전체 API + 웹 화면
// 모든 모드에서 /health·/setup/status가 같은 형식으로 답하고, 운영 빌드면 웹 화면도 같은 포트에서 내보낸다.

export interface AppServices {
  jwtManager: JwtSessionManagerImpl;
  // 초대 링크 (관리자가 만들고, 받은 사람이 직접 가입)
  inviteLinks: InviteLinkService;
  adminPin: AdminPinServiceImpl;
  totpService: TotpServiceImpl;
  userAuth: UserAuthService;
  sharedLink: SharedLinkService;
  settings: SystemSettingsService;
  // 모듈 라우터에서 사용할 DB 프로바이더 (모듈이 @fieldstack/core를 직접 import하지 않아도 되도록)
  db: DbProvider;
  eventBus: EventBus;
  serviceRegistry: ServiceRegistry;
  scheduler: Scheduler;
  // 영구 데이터 위치 (데이터 루트·업로드·모듈 데이터). 모듈은 파일을 여기 아래에만 쓴다.
  dataPaths: DataPaths;
  // 로그인·TOTP·관리자 PIN 시도 횟수 제한 (기록은 DB auth_attempts)
  attempts: AttemptLimiter;
  // 외부 API 연동 (요청 수·한도·멈춤·키). 모듈은 register 후 call로 외부 요청을 보낸다.
  integrations: IntegrationService;
  // 파일 저장소 (로컬·NAS·S3 호환). 모듈은 registerKind 후 put/read/remove로 파일을 다루고 ref만 자기 표에 넣는다.
  storage: StorageService;
  // 저장소 사이 파일 옮기기 작업 (관리자 화면)
  storageMoves: StorageMoveService;
  // 외부 API 키·S3 키 암호화 (secret.key / ENCRYPTION_KEY)
  secretBox: SecretBox;
  // 앱 안 백업·예약·복원 (단계 12)
  backups: BackupManager;
  // 인앱 알림함 (단계 13). 모듈은 registerEvent 후 notifyUser / notifyAdmins 로 알린다 (외부 푸시·이메일 없음).
  notifications: NotificationService;
  // 환율 환산 (단계 14). 날짜별 ECB 환율(Frankfurter)을 DB에 저장해 다시 쓴다. 외부 요청은 integrations 를 거친다.
  exchangeRates: ExchangeRateService;
  // 사용자 개인 설정 읽기 (단계 14 — 모듈이 사용자 시간대·표시 통화를 알아야 할 때)
  prefs: { get(userId: string): Promise<{ timezone: string | null; currency: string | null }> };
  // 감사 로그 (5부 F4) — 로그인·계정·관리자 동작. 비밀값은 넣지 않는다.
  audit: AuditLogService;
  // 관리자 PIN 확인 증표 (5부 F5 ④) — PIN을 맞히면 5분, 사용자·세션에 묶임. 서버 메모리에만.
  pinGrants: PinGrantStore;
  // 가입·로그인 방식 (보안 탭, 5부 F5 ①) — system_settings의 auth.* 키
  authPolicy: AuthPolicyService;
  // 패스키 (5부 F5 ②) — 등록·로그인 확인, 주소(RP ID) 규칙
  passkeys: PasskeyService;
  // 싱글 사인온 (5부 F5 ③) — 공급자 설정·계정 연결
  oidc: OidcService;
  // 싱글 사인온 로그인 한 번의 흐름 (state·nonce·PKCE — 메모리에만)
  oidcFlows: OidcFlowService;
  // 로그인 방법(패스키·싱글 사인온 연결)을 바꾸기 전 본인 확인 증표 — PIN 증표와 같은 장치 (5분, 사용자·세션에 묶임, 메모리에만)
  identityGrants: PinGrantStore;
  // 잠김 방지 — 로그인할 방법이 하나도 없게 되는 변경을 막는다
  loginGuard: LoginGuard;
}

export interface InitServicesOptions {
  /** Core 마이그레이션 폴더 (기본: 이 프로그램의 migrations/core) */
  coreMigrationsDir?: string;
  /** 모듈 폴더 */
  modulesDir?: string;
  env?: NodeJS.ProcessEnv;
}

/** 상태 정보가 없을 때(테스트 등에서 앱만 만들 때) 쓰는 "준비됨" 상태 */
const READY_STATUS: StatusSource = {
  status: () => ({ installed: true, ready: true, state: 'ready' }),
  dbHealth: async () => ({ status: 'ok' }),
};

function createBaseApp(status: StatusSource): express.Application {
  const app = express();

  // 리버스 프록시(Tailscale Serve 등) 뒤: 설정에서 켠 경우에만, 믿는 프록시 주소에서 온 연결의
  // X-Forwarded-For로 실제 접속 주소(req.ip)를 정한다. 기본은 꺼짐 — 아무나 헤더로 주소를 꾸밀 수 없게.
  const trustProxy = getSettings().trustProxy.value;
  app.set('trust proxy', trustProxy === false ? false : trustProxy);

  app.use(requestLogger);
  const { forceHttps: https, appUrl, allowedOrigins } = getSettings();
  if (https.value) app.use(forceHttps(appUrl.value));

  // 다른 주소의 화면에서 API 부르기(CORS): ALLOWED_ORIGINS에 적은 주소만. 적지 않았으면 운영은 닫고 개발은 연다
  if (allowedOrigins.value.length > 0) app.use(cors({ origin: allowedOrigins.value }));
  else if (process.env['NODE_ENV'] !== 'production') app.use(cors());

  // 미디어 후기 하나가 5만 자(한글로 약 150KB)까지라 기본 한도(100KB)로는 모자라다
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.use('/health', createHealthRouter(status));
  app.get('/setup/status', createSetupStatusHandler(status));
  return app;
}

/** 설치가 끝난 뒤의 /setup/* 요청 (설치 API는 설치 모드에서만) */
function mountSetupClosed(app: express.Application): void {
  app.use('/setup', (_req, res) => {
    res.status(409).json({
      success: false,
      code: 'ALREADY_INSTALLED',
      error: '이미 설치되어 있습니다.',
      hint: '로그인 화면에서 기존 관리자 계정으로 로그인하세요.',
    });
  });
}

// API 경로 — 웹 화면(index.html)으로 대신 답하지 않는다 (없는 API는 404 JSON)
const API_PREFIXES = ['/api/', '/auth/', '/core/', '/admin/', '/setup/', '/health', '/s/'];

/**
 * 빌드된 웹 화면을 내보내는 미들웨어. 화면은 해시 라우팅(#login 등)이라
 * HTML을 원하는 GET 요청(새로 고침 포함)만 index.html로 답하고, API 경로는 넘긴다.
 * 프로그램 폴더 경로에 '.'으로 시작하는 폴더가 있어도 되도록 sendFile에 root를 준다
 * (절대 경로로 주면 send가 dotfiles로 보고 404 → 500이 됨).
 */
export function createFrontendHandlers(publicDir: string): express.RequestHandler[] {
  const fallback: express.RequestHandler = (req, res, next) => {
    const isPage =
      (req.method === 'GET' || req.method === 'HEAD') &&
      !API_PREFIXES.some((p) => req.path === p.replace(/\/$/, '') || req.path.startsWith(p)) &&
      req.accepts('html') === 'html';
    if (!isPage) {
      next();
      return;
    }
    res.sendFile('index.html', { root: publicDir });
  };
  return [express.static(publicDir), fallback];
}

/**
 * 운영 빌드: 빌드된 웹 화면(apps/api/public)을 같은 포트에서 내보낸다.
 * 개발 모드에서는 Vite 개발 서버가 웹 화면을 맡으므로 건너뛴다.
 */
function mountFrontend(app: express.Application): void {
  const publicDir = path.join(__dirname, '..', 'public');
  if (process.env['NODE_ENV'] !== 'production' || !fs.existsSync(publicDir)) return;
  // Express 5 + path-to-regexp v8: '*' 와일드카드 미지원 → app.use() 로 catch-all 처리
  for (const handler of createFrontendHandlers(publicDir)) app.use(handler);
}

/** 없는 API 경로: JSON 404 (Express 기본 HTML 대신) */
function mountNotFound(app: express.Application): void {
  app.use((req, res) => {
    res.status(404).json({ success: false, code: 'NOT_FOUND', error: `Not found: ${req.method} ${req.path}` });
  });
}

// ── 앱 모드 ───────────────────────────────────────────────────

export interface AppModeOptions {
  status?: StatusSource;
  hooks?: AdminHooks;
  /** 모듈 폴더 (모듈 다시 읽기가 보는 곳, 기본: resolveModulesDir()) */
  modulesDir?: string;
}

export function createAppWithPublicRouter(
  services: AppServices,
  getRenderer: (resourceType: string) => SharedLinkRenderer | undefined,
  opts: AppModeOptions = {},
) {
  const app = createBaseApp(opts.status ?? READY_STATUS);
  mountSetupClosed(app);

  // 2단계 인증 요구가 켜져 있으면 TOTP도 패스키도 등록하지 않은 사용자는 등록·로그아웃만 (모든 API 앞에서)
  app.use(createMfaGate(services));
  app.use('/auth/passkey', createPasskeyRouter(services));
  app.use('/auth/invite', createInviteRouter(services));
  app.use('/auth/oidc', createOidcRouter(services));
  app.use('/auth', createAuthRouter(services));
  app.use('/core/share', createShareRouter(services));
  app.use('/core/notifications', createNotificationsRouter(services));
  app.use('/core', createCoreRouter(services, opts.modulesDir ? { modulesDir: opts.modulesDir } : {}));
  app.use('/admin', createAdminRouter(services, opts.hooks));
  app.use('/s', createPublicRouter(services.sharedLink, getRenderer));
  // 모듈 라우터 디스패처 — ModuleRegistry에 등록된 모듈을 동적으로 서빙
  app.use(ModuleRegistry.getInstance().dispatcher());

  mountFrontend(app);
  mountNotFound(app);
  return app;
}

// ── 시작 중·오류 모드 (설치는 됐지만 아직 앱이 준비 안 됨) ─────

export function createNotReadyApp(status: StatusSource): express.Application {
  const app = createBaseApp(status);
  // 설치 전인데 멈춘 경우(예: 데이터 폴더에 쓸 수 없음)는 "이미 설치됨"이 아니라 "준비 안 됨"으로 답한다
  app.use('/setup', (req, res, next) => {
    const s = status.status();
    if (s.installed) {
      next();
      return;
    }
    res.status(503).json({
      success: false,
      code: 'NOT_READY',
      error: s.state === 'error' ? `설치를 시작할 수 없습니다: ${s.error?.message ?? '알 수 없는 오류'}` : '서버가 준비 중입니다.',
      state: s.state,
    });
  });
  mountSetupClosed(app);
  for (const prefix of ['/auth', '/core', '/admin', '/api', '/s']) {
    app.use(prefix, (_req, res) => {
      const s = status.status();
      res.status(503).json({
        success: false,
        code: 'NOT_READY',
        error:
          s.state === 'error'
            ? `서버를 시작하지 못했습니다: ${s.error?.message ?? '알 수 없는 오류'}`
            : '서버가 시작하는 중입니다. 잠시 후 다시 시도하세요.',
        state: s.state,
      });
    });
  }
  mountFrontend(app);
  mountNotFound(app);
  return app;
}

// ── 설치 모드 (installed.lock 없을 때) ─────────────────────────

export function createSetupApp(deps: SetupRouterDeps & { status: StatusSource }): express.Application {
  const app = createBaseApp(deps.status);
  app.use('/setup', createSetupRouter(deps));
  mountFrontend(app);
  mountNotFound(app);
  return app;
}

// ── Error handler 마운트 (반드시 모든 라우트 등록 후 마지막에 호출) ──

export function finalizeApp(app: express.Application): void {
  app.use(errorHandler);
}

// ── DB 초기화 ────────────────────────────────────────────────

export async function initDb(): Promise<DbProvider> {
  const { getDb } = await import('@fieldstack/core');
  return getDb();
}

// ── 마이그레이션 실행 ─────────────────────────────────────────

export async function runMigrations(db: DbProvider): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  const coreDir = path.join(__dirname, 'migrations', 'core');
  const runner = new FileMigrationRunner(db, 'core', coreDir);
  await runner.run();
}

// ── 서비스 초기화 ─────────────────────────────────────────────

export async function initServices(db: DbProvider, opts: InitServicesOptions = {}): Promise<AppServices> {
  // 실행 중 모드 전환에서도 불리므로 프로세스를 끄지 않는 parseEnv를 쓴다.
  const env = parseEnv(process.env);

  const {
    JwtSessionManagerImpl,
    AdminPinServiceImpl,
    TotpServiceImpl,
    UserAuthService,
    SharedLinkService,
    SystemSettingsService,
    passkeyDefaultOrigins,
  } = await import('@fieldstack/core');

  const appSettings = getSettings();
  const jwtSecrets = resolveJwtSecrets(appSettings);
  const jwtManager = new JwtSessionManagerImpl(db, jwtSecrets.access, jwtSecrets.refresh, {
    normal: appSettings.sessionDuration.value,
    remember: appSettings.sessionDurationRemember.value,
  });
  const appUrl = appSettings.appUrl.value ?? null;
  const adminPin = new AdminPinServiceImpl(db);
  const totpService = new TotpServiceImpl(db, env.TOTP_ISSUER);
  const userAuth = new UserAuthService(db, jwtManager, totpService);
  const settings = new SystemSettingsService(db);
  const sharedLink = new SharedLinkService(db, settings, appUrl);

  const eventBus = EventBus.getInstance();
  const serviceRegistry = ServiceRegistry.getInstance();
  const scheduler = Scheduler.getInstance();
  scheduler.setDb(db);

  const dataPaths = appSettings.paths;
  const attempts = new AttemptLimiter(db);
  const secretBox = new SecretBox({ env: opts.env ?? process.env, keyFile: dataPaths.secretKeyFile });
  const integrations = new IntegrationService(db, secretBox);
  integrations.register(FRANKFURTER_INTEGRATION);
  // 저장소 비밀값(S3 키)도 외부 API 키와 같은 암호화 키(secret.key / ENCRYPTION_KEY)를 쓴다
  const storage = new StorageService(db, secretBox, { localRoot: dataPaths.uploadsDir });
  await storage.init();
  const storageMoves = new StorageMoveService(db, storage);

  const dirs = {
    coreDir: opts.coreMigrationsDir ?? path.join(__dirname, 'migrations', 'core'),
    modulesDir: opts.modulesDir ?? resolveModulesDir(),
  };
  const procEnv = opts.env ?? process.env;
  const notifications = new NotificationService(db);
  registerCoreEvents(notifications);
  const audit = new AuditLogService(db);
  setActiveAudit(audit);
  await audit.prune();
  const backups = new BackupManager({
    db,
    provider: appSettings.dbProvider.value,
    paths: dataPaths,
    backupDir: () => getSettings().backupDir.value,
    backupDirSource: () => getSettings().backupDir.source,
    secretBox,
    storage,
    scheduler,
    coreMigrationsDir: dirs.coreDir,
    modulesDir: dirs.modulesDir,
    env: procEnv,
    restoreTarget: () => restoreTargetFromSettings(getSettings(), procEnv, dirs),
    onHistory: async (entry) => {
      await notifications.safe('backup', () => notifyBackupHistory(notifications, entry));
      // 복원이 끝난 때는 앱이 새 서비스로 다시 시작한 뒤라, 지금 쓰는 감사 로그(새 DB 연결)에 남긴다
      await (activeAudit() ?? audit).recordHistory(entry);
    },
  });
  backups.applySchedule();
  // 서버가 꺼져 있던 동안·알림을 넣지 못한 최근 백업 실패를 알림함에 맞춘다 (같은 기록은 한 번만)
  await notifications.safe('backup-sync', () => syncBackupFailures(notifications, backups.history()));
  // 백업·복원 기록 중 감사 로그에 아직 없는 것(복원으로 DB가 바뀐 뒤·서버가 꺼져 있던 동안)을 채운다
  await audit.syncHistory(backups.history());

  const exchangeRates = new ExchangeRateService(db, integrations);
  const prefs = {
    get: async (userId: string) => {
      const p = await readPrefs(db, userId);
      return { timezone: p.timezone, currency: p.currency };
    },
  };

  const pinGrants = new PinGrantStore();
  const authPolicy = new AuthPolicyService(settings);
  const passkeys = new PasskeyService(db, {
    defaultOrigins: passkeyDefaultOrigins([appUrl, ...appSettings.allowedOrigins.value]),
    savedSite: async () => savedPasskeySite(await authPolicy.get()),
    rpName: env.TOTP_ISSUER,
  });
  const identityGrants = new PinGrantStore();
  const oidc = new OidcService(db, settings, secretBox, {
    serverUrls: [...(appUrl ? [appUrl] : []), ...appSettings.allowedOrigins.value],
  });
  const oidcFlows = new OidcFlowService(oidc, authPolicy);
  const loginGuard = new LoginGuard(authPolicy, passkeys, oidc);

  const inviteLinks = new InviteLinkService(db, appUrl);

  return { jwtManager, inviteLinks, adminPin, totpService, userAuth, sharedLink, settings, db, eventBus, serviceRegistry, scheduler, dataPaths, attempts, integrations, storage, storageMoves, secretBox, backups, notifications, exchangeRates, prefs, audit, pinGrants, authPolicy, passkeys, oidc, oidcFlows, identityGrants, loginGuard };
}
