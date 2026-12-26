import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { IncomingMessage, ServerResponse } from 'node:http';

import type express from 'express';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import {
  createAppWithPublicRouter,
  createNotReadyApp,
  createSetupApp,
  finalizeApp,
  initServices,
  runMigrations,
  type AppServices,
  type InitServicesOptions,
} from './app';
import type { MaintenanceRunner } from './backup/manager';
import {
  checkCurrentDataDir,
  dataDirFailure,
  DATA_DIR_NOT_WRITABLE,
  type DataDirCheck,
} from './config/data-dir-check';
import { EnvError, parseEnv } from './config/env';
import { getSettings, reloadSettings, SettingsError } from './config/settings';
import {
  buildBackendRouteRegistrations,
  loadModulesFromDisk,
  scanModuleEntries,
  validateModuleDependencies,
} from './loader';
import { log } from './middleware/logger';
import { loadModulesIntoRegistry, ModuleRegistry } from './module-registry';
import { resolveModulesDir } from './modules-dir';
import type { DbHealth, RuntimeError, RuntimeMode, SetupStatus, StatusSource } from './routes/health';
import { openSetupDb, type FirstSession } from './routes/setup';
import { classifyDbError, sanitizeErrorMessage } from './setup/db-errors';
import {
  findFileEvidence,
  inspectDatabase,
  recoveryGuide,
  sqliteDataMissing,
  SQLITE_DATA_MISSING,
  type Evidence,
} from './setup/existing-data';
import { Installer, type DbConfigInput, type InstallStep, type StartAppResult } from './setup/installer';
import { getInstallState, readSetupState } from './setup/mode';
import { checkJwtSecrets } from './setup/secret-check';
import { SetupCode } from './setup/setup-code';
import type { ListenInfo, RuntimeInfoSource } from './system-status';
import { tunnelManager } from './tunnel/cloudflare-tunnel';

// ── 서버 실행 상태 (한 프로세스·한 포트에서 모드 전환) ─────────────
//
// 예전에는 설치가 끝나면 process.exit(0)으로 꺼지고 바깥(PM2·Docker)이 다시 켜 주기를 기대했다.
// 이제는 HTTP 서버 하나가 요청을 runtime.handle로 넘기고, runtime이 모드에 맞는 앱으로 바꿔 끼운다.
//
//   설치 모드(setup / recovery_needed) ──설치 완료──▶ 시작 중(starting) ──▶ 앱 모드(ready)
//                                                        │ DB 장애 등
//                                                        ▼
//                                                     오류(error) ──자동 재시도──▶ 시작 중
//   앱 모드 ──완전 초기화──▶ 설치 모드
//
// 앱 시작(마이그레이션·모듈·스케줄러)은 한 번에 하나만 돌고(겹친 요청은 같은 작업을 기다림),
// 끝낼 때(종료·완전 초기화)는 스케줄러·모듈·터널·DB 연결을 정리한다.

export interface RuntimeDeps {
  /** 앱 모드 DB 연결 (기본: core getDb 싱글턴을 비우고 다시 연결) */
  connectDb(): Promise<DbProvider>;
  /** 앱 모드 DB 연결 해제 (기본: disconnect + 싱글턴 비우기) */
  releaseDb(db: DbProvider): Promise<void>;
  runCoreMigrations(db: DbProvider): Promise<void>;
  initServices(db: DbProvider, opts?: InitServicesOptions): Promise<AppServices>;
  /** 모듈 스캔·마이그레이션·라우터 등록 (모듈이 스케줄 작업도 등록) */
  loadModules(services: AppServices): Promise<void>;
  /** 앱 모드 Express 앱 만들기 */
  buildApp(services: AppServices, runtime: ServerRuntime): Promise<express.Application>;
  /** 설치 마법사가 쓰는 DB 연결 */
  openSetupDb(cfg: DbConfigInput): Promise<DbProvider>;
  /** Core 마이그레이션 폴더 (설치 마법사용) */
  migrationsDir: string;
  /** 설치 모드에 들어갈 때 (안내 배너·설치 코드 표시) */
  onSetupMode?(info: { setupCode: SetupCode; evidence: Evidence[] }): void;
  /** 앱 모드가 준비됐을 때 */
  onReady?(): void;
  /** 자동 재시도 간격 (ms) — 실패할 때마다 다음 값, 끝 값을 계속 씀 */
  retryDelaysMs: number[];
  /** 테스트용: 설치 단계마다 */
  afterInstallStep?(step: InstallStep): void | Promise<void>;
  /** 데이터 폴더 쓰기 확인 (기본: 지금 설정의 데이터 루트에 파일을 만들고 지워 봄) */
  checkDataDir(): DataDirCheck;
  /** Core 마이그레이션 폴더 (앱 모드 — 관리 상태 화면이 적용 안 된 파일을 셈) */
  coreMigrationsDir: string;
  /** 모듈 폴더 (관리 상태 화면이 module.json을 읽음) */
  modulesDir: string;
  env: NodeJS.ProcessEnv;
}


export function defaultRuntimeDeps(overrides: Partial<RuntimeDeps> = {}): RuntimeDeps {
  const modulesDir = overrides.modulesDir ?? resolveModulesDir();
  return {
    connectDb: async () => {
      const { getDb, resetDb } = await import('@fieldstack/core');
      resetDb();
      return getDb();
    },
    releaseDb: async (db) => {
      const { resetDb } = await import('@fieldstack/core');
      await db.disconnect().catch(() => undefined);
      resetDb();
    },
    runCoreMigrations: runMigrations,
    initServices,
    loadModules: async (services) => {
      const registry = ModuleRegistry.getInstance();
      registry.clearFailures();
      const entries = await loadModulesFromDisk(modulesDir);
      // module.json이 깨진 모듈은 그 모듈만 실패로 남기고 나머지는 계속 (앱 전체가 멈추지 않게)
      const { manifests, invalid } = scanModuleEntries(entries);
      for (const bad of invalid) registry.recordFailure(bad.name, 'manifest', bad.error);
      const depIssues = validateModuleDependencies(manifests);
      registry.setDependencyIssues(depIssues);
      if (depIssues.length > 0) {
        log.warn('loader', `dependency issues detected`);
        for (const issue of depIssues) {
          log.warn('loader', `  "${issue.moduleName}" missing: ${issue.missingDependencies.join(', ')}`);
        }
      }
      const registrations = buildBackendRouteRegistrations(manifests);
      const enabledCount = manifests.filter((m) => m.enabled).length;
      log.info('loader', `loading ${enabledCount} module(s)…`);
      await loadModulesIntoRegistry(registrations, manifests, modulesDir, services);
      log.success('loader', `${enabledCount} module(s) mounted`);
    },
    buildApp: async (services, runtime) => {
      const { getSharedLinkRenderer } = await import('@fieldstack/core');
      return createAppWithPublicRouter(services, getSharedLinkRenderer, {
        status: runtime,
        modulesDir,
        hooks: { onFactoryReset: () => runtime.resetToSetup(), systemInfo: runtime, modulesDir },
      });
    },
    openSetupDb,
    migrationsDir: path.join(__dirname, 'migrations', 'core'),
    retryDelaysMs: [5_000, 10_000, 30_000, 60_000],
    checkDataDir: checkCurrentDataDir,
    coreMigrationsDir: path.join(__dirname, 'migrations', 'core'),
    modulesDir,
    env: process.env,
    ...overrides,
  };
}

/** 앱 시작 실패 (단계별로 안내를 붙임) */
class StartFailure extends Error {
  public constructor(public readonly info: Omit<RuntimeError, 'nextRetryAt'>) {
    super(info.message);
    this.name = 'StartFailure';
  }
}

const DB_PING_TIMEOUT_MS = 2_000;

/** 파일이 있는지·크기·수정 시각 (되돌려 놓았는지 알아보는 데만 씀) */
function sqliteFileFingerprint(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

export class ServerRuntime implements StatusSource, RuntimeInfoSource, MaintenanceRunner {
  private mode: RuntimeMode = 'starting';
  private handler: express.Application;
  private services: AppServices | null = null;
  private startPromise: Promise<StartAppResult> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryIndex = 0;
  private lastError: RuntimeError | null = null;
  private evidence: Evidence[] = [];
  private installer: Installer | null = null;
  private setupCode: SetupCode | null = null;
  private stopped = false;
  /** SQLite 데이터 없음으로 멈췄을 때 파일 상태 (바뀌면 바로 다시 시도) */
  private sqliteFingerprint: string | null = null;
  /** 앱 모드를 끝까지 시작한 횟수 (테스트에서 "한 번만 시작"을 확인) */
  public startCount = 0;
  /** 마지막 데이터 폴더 쓰기 확인 결과 */
  private dataDirCheck: DataDirCheck | null = null;
  private listen: ListenInfo | null = null;
  /** 서버(프로세스)가 시작한 시각 */
  public readonly startedAt = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();

  public constructor(private readonly deps: RuntimeDeps) {
    this.handler = createNotReadyApp(this);
  }

  /** http.createServer에 넘기는 요청 처리기 — 지금 모드의 앱으로 넘긴다 */
  public readonly handle = (req: IncomingMessage, res: ServerResponse): void => {
    this.handler(req, res);
  };

  public get currentMode(): RuntimeMode {
    return this.mode;
  }

  /** 지금 앱 모드 서비스 (테스트·종료용) */
  public get appServices(): AppServices | null {
    return this.services;
  }

  /** 관리 상태 화면용 런타임 정보 */
  public get runtimeDeps(): Pick<RuntimeDeps, 'coreMigrationsDir' | 'modulesDir' | 'env'> {
    return { coreMigrationsDir: this.deps.coreMigrationsDir, modulesDir: this.deps.modulesDir, env: this.deps.env };
  }

  public setListenInfo(info: ListenInfo | null): void {
    this.listen = info;
  }

  public get listenInfo(): ListenInfo | null {
    return this.listen;
  }

  /** 데이터 폴더를 지금 다시 확인한다 (관리 상태 화면) */
  public recheckDataDir(): DataDirCheck {
    this.dataDirCheck = this.deps.checkDataDir();
    return this.dataDirCheck;
  }

  public get lastDataDirCheck(): DataDirCheck | null {
    return this.dataDirCheck;
  }

  /** 서버 시작: 데이터 폴더 확인 → 설치 표시가 있으면 앱 모드, 없으면 설치 모드 */
  public async boot(): Promise<void> {
    await this.proceed();
  }

  /**
   * 데이터 폴더에 쓸 수 있으면 다음으로 (설치 표시 있으면 앱 시작, 없으면 설치 화면).
   * 못 쓰면 오류 상태로 두고 저절로 다시 확인한다 — 설치 단계에 가서야 EACCES로 드러나지 않게.
   */
  private async proceed(): Promise<void> {
    if (!this.ensureDataDirWritable()) return;
    if (getInstallState().installed) {
      await this.startApp();
    } else {
      this.enterSetup();
    }
  }

  private ensureDataDirWritable(): boolean {
    const check = this.recheckDataDir();
    if (check.writable) {
      if (this.lastError?.code === DATA_DIR_NOT_WRITABLE) {
        log.success('api', `데이터 폴더에 쓸 수 있습니다: ${check.root}`);
        this.lastError = null;
        this.retryIndex = 0;
      }
      return true;
    }
    const info = dataDirFailure(check);
    const firstTime = this.lastError?.code !== DATA_DIR_NOT_WRITABLE;
    this.clearRetry();
    this.mode = 'error';
    this.installer = null;
    this.setupCode = null;
    this.handler = createNotReadyApp(this);
    this.lastError = { ...info };
    if (firstTime) {
      log.error('api', `시작을 멈춤 [${info.code}] ${info.message} — ${info.detail}`);
      log.error('api', `  → ${info.hint}`);
    }
    if (!this.stopped) this.scheduleRetry();
    return false;
  }

  // ── 설치 모드 ────────────────────────────────────────────────

  private enterSetup(): void {
    this.setupCode = SetupCode.create(this.deps.env);
    this.installer = new Installer({
      openDb: (cfg) => this.deps.openSetupDb(cfg),
      migrationsDir: this.deps.migrationsDir,
      startApp: () => this.startApp(),
      env: this.deps.env,
      ...(this.deps.afterInstallStep ? { afterStep: this.deps.afterInstallStep } : {}),
    });
    this.refreshEvidence();
    const app = createSetupApp({
      setupCode: this.setupCode,
      installer: this.installer,
      openDb: (cfg) => this.deps.openSetupDb(cfg),
      status: this,
      firstSession: (req, email) => this.firstSession(req, email),
    });
    finalizeApp(app);
    this.handler = app;
    log.warn('api', `SETUP MODE — installation wizard active`);
    if (this.evidence.length > 0) {
      log.warn('setup', `설치 표시(installed.lock)가 없지만 기존 데이터가 있어 새 관리자 등록을 막습니다:`);
      for (const e of this.evidence) log.warn('setup', `  ${e.message}${e.path ? ` (${e.path})` : ''}`);
    }
    this.deps.onSetupMode?.({ setupCode: this.setupCode, evidence: this.evidence });
  }

  /**
   * 설치를 마친 그 요청에 줄 첫 관리자의 세션 (오너 결정 2026-12-26 — 방금 마법사에서 만든 계정이라 다시 묻지 않음).
   * 설치 라우터만 부르고, 그 라우터는 앱 모드로 바뀌면서 없어진다. 못 만들면 null — 로그인 화면으로 가면 된다.
   */
  private async firstSession(req: express.Request, email: string): Promise<FirstSession | null> {
    const services = this.services;
    if (this.mode !== 'ready' || !services) return null;
    try {
      const userId = await services.userAuth.findUserIdByEmail(email);
      if (!userId) return null;
      const tokens = await services.jwtManager.issueTokens({ userId, sessionId: crypto.randomUUID() });
      await services.audit.recordFor(req, {
        action: 'auth.login',
        actor: { userId, email },
        detail: '설치 마법사 — 방금 만든 관리자로 바로 로그인',
      });
      return { email, isAdmin: true, tokens };
    } catch (err) {
      log.warn('setup', `설치 뒤 바로 로그인하지 못했습니다 — 로그인 화면을 씁니다: ${sanitizeErrorMessage((err as Error).message)}`);
      return null;
    }
  }

  /** 파일 흔적을 다시 본다 (사용자가 파일을 되돌리거나 옮겼을 수 있음) */
  private refreshEvidence(): void {
    this.evidence = findFileEvidence(getSettings().paths, readSetupState()?.attemptId ?? null);
    if (!this.installer?.inProgress) {
      this.mode = this.evidence.length > 0 ? 'recovery_needed' : 'setup';
    }
  }

  // ── 앱 모드 시작 ────────────────────────────────────────────

  /**
   * 앱 모드로 시작한다. 이미 시작 중이면 같은 작업을 기다리고, 이미 준비됐으면 바로 끝난다.
   * 실패하면 오류 모드로 두고 (다시 해서 나을 수 있는 오류면) 자동으로 다시 시도한다.
   */
  public startApp(): Promise<StartAppResult> {
    if (this.mode === 'ready') return Promise.resolve({ ok: true });
    if (this.stopped) {
      return Promise.resolve({
        ok: false,
        error: { code: 'STOPPING', message: '서버를 끄는 중입니다.', hint: '' },
      });
    }
    if (this.startPromise) return this.startPromise;
    this.clearRetry();
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<StartAppResult> {
    this.mode = 'starting';
    this.installer = null;
    this.setupCode = null;
    this.evidence = [];
    this.handler = createNotReadyApp(this);

    let db: DbProvider | null = null;
    let services: AppServices | null = null;
    try {
      const dirCheck = this.recheckDataDir();
      if (!dirCheck.writable) throw new StartFailure(dataDirFailure(dirCheck));

      // 설정 다시 읽기 (설치 마법사가 방금 쓴 DB 설정 반영)
      try {
        reloadSettings();
      } catch (err) {
        if (err instanceof SettingsError) {
          throw new StartFailure({
            code: 'CONFIG_INVALID',
            message: '설정 값이 잘못됐습니다.',
            hint: `설정 파일이나 환경변수를 고친 뒤 기다리면 다시 시도합니다: ${err.issues.join('; ')}`,
            retryable: true,
          });
        }
        throw err;
      }
      try {
        parseEnv(this.deps.env);
      } catch (err) {
        if (err instanceof EnvError) {
          throw new StartFailure({
            code: 'CONFIG_INVALID',
            message: '환경변수 값이 잘못됐습니다.',
            hint: `환경변수를 고치고 서버를 다시 시작하세요: ${err.issues.join('; ')}`,
            retryable: false,
          });
        }
        throw err;
      }
      const shortSecrets = checkJwtSecrets(this.deps.env)?.warnings ?? [];
      if (shortSecrets.length > 0) {
        throw new StartFailure({
          code: 'CONFIG_INVALID',
          message: `${shortSecrets.map((w) => w.name).join('·')} 값이 32글자보다 짧습니다.`,
          hint: '그 줄을 지우거나(저절로 만듦) 32글자 이상인 무작위 값으로 바꾸고 서버를 다시 시작하세요. 설치 정보와 데이터는 그대로입니다.',
          retryable: false,
        });
      }
      const settings = getSettings();
      if (settings.dbProvider.value === 'postgres' && !settings.databaseUrl.value) {
        throw new StartFailure({
          code: 'CONFIG_DB_MISSING',
          message: '설치 표시는 있는데 DB 연결 설정이 없습니다.',
          hint: `설정 파일(${settings.paths.configFile})을 백업에서 되돌리거나 DATABASE_URL 환경변수를 정하세요. 파일이 생기면 저절로 다시 시도합니다. 설치 마법사는 열지 않습니다(기존 설치를 새 설치로 바꾸지 않도록).`,
          retryable: true,
        });
      }

      // SQLite: 설치 표시는 있는데 DB 파일이 없으면, 연결하지 않는다 (연결하면 빈 DB 파일을 새로 만들어
      // "설치됨·준비됨"인데 계정이 없는 상태가 된다). 파일이 되돌아오면 다시 시도해서 앱으로 간다.
      const sqliteFile =
        settings.dbProvider.value === 'sqlite' && settings.sqlitePath.value !== ':memory:'
          ? settings.sqlitePath.value
          : null;
      if (sqliteFile && !fs.existsSync(sqliteFile)) {
        throw new StartFailure(sqliteDataMissing('missing', sqliteFile, settings.paths));
      }

      log.info('db', `connecting (${settings.dbProvider.value})…`);
      try {
        db = await this.deps.connectDb();
      } catch (err) {
        throw new StartFailure(classifyDbError(err));
      }
      if (sqliteFile) {
        // 파일은 있지만 사용자·설치 기록이 전혀 없는 빈 DB면 (빈 파일로 바뀜·다른 파일) 마이그레이션 전에 멈춘다.
        // 설치 마법사는 관리자를 만든 뒤에야 설치 표시를 쓰므로, 설치된 DB에는 계정이 있다.
        let inspection: Awaited<ReturnType<typeof inspectDatabase>>;
        try {
          inspection = await inspectDatabase(db);
        } catch (err) {
          throw new StartFailure(classifyDbError(err));
        }
        if ((inspection.userCount ?? 0) === 0 && inspection.installId === null && inspection.modules.length === 0) {
          throw new StartFailure(sqliteDataMissing('empty', sqliteFile, settings.paths));
        }
      }
      log.info('db', `running migrations…`);
      try {
        await this.deps.runCoreMigrations(db);
      } catch (err) {
        const info = classifyDbError(err);
        throw new StartFailure({ ...info, message: `마이그레이션 실패: ${info.message}` });
      }
      services = await this.deps.initServices(db, {
        coreMigrationsDir: this.deps.coreMigrationsDir,
        modulesDir: this.deps.modulesDir,
        env: this.deps.env,
      });
      services.backups.setMaintenanceRunner(this);
      log.success('db', `${settings.dbProvider.value} ready`);

      await this.deps.loadModules(services);

      const app = await this.deps.buildApp(services, this);
      finalizeApp(app);

      if (this.stopped) throw new StartFailure({ code: 'STOPPING', message: '서버를 끄는 중입니다.', hint: '', retryable: false });

      this.services = services;
      this.handler = app;
      this.mode = 'ready';
      this.lastError = null;
      this.retryIndex = 0;
      this.startCount += 1;
      log.success('api', `앱 모드 준비됨 — 로그인할 수 있습니다.`);
      this.deps.onReady?.();
      return { ok: true };
    } catch (err) {
      // 반쯤 시작한 것 정리
      if (services) await this.teardownServices(services);
      else if (db) await this.deps.releaseDb(db);

      const info: Omit<RuntimeError, 'nextRetryAt'> =
        err instanceof StartFailure
          ? err.info
          : {
              code: 'START_FAILED',
              message: '앱을 시작하지 못했습니다.',
              hint: '서버 로그를 확인하세요.',
              detail: sanitizeErrorMessage(err instanceof Error ? err.message : String(err)),
              retryable: true,
            };
      // 연결을 닫은 뒤의 파일 상태를 기억 (닫을 때 파일이 바뀔 수 있음) — 이것과 달라지면 바로 다시 본다
      this.sqliteFingerprint =
        info.code === SQLITE_DATA_MISSING ? sqliteFileFingerprint(getSettings().sqlitePath.value) : null;
      this.mode = 'error';
      this.lastError = { ...info };
      log.error('api', `앱 시작 실패 [${info.code}] ${info.message}${info.detail ? ` — ${info.detail}` : ''}`);
      if (info.hint) log.error('api', `  → ${info.hint}`);
      if (info.retryable && !this.stopped) this.scheduleRetry();
      return { ok: false, error: { code: info.code, message: info.message, hint: info.hint, ...(info.detail ? { detail: info.detail } : {}) } };
    }
  }

  private scheduleRetry(): void {
    const delays = this.deps.retryDelaysMs;
    const delay = delays[Math.min(this.retryIndex, delays.length - 1)] ?? 60_000;
    this.retryIndex += 1;
    if (this.lastError) this.lastError.nextRetryAt = new Date(Date.now() + delay).toISOString();
    log.info('api', `${Math.round(delay / 1000)}초 뒤 다시 시도합니다.`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryOrSetup();
    }, delay);
    this.retryTimer.unref?.();
  }

  /**
   * 오류 모드에서 다시 시도. 그 사이 설치 표시를 치웠으면(의도한 새 설치) 앱을 시작하지 않고
   * 설치 화면으로 간다 — 남은 흔적이 있으면 거기서 다시 "복구 필요"로 막는다.
   */
  private retryOrSetup(): void {
    if (this.mode !== 'error' || this.startPromise) return;
    if (!getInstallState().installed) {
      this.clearRetry();
      if (!this.ensureDataDirWritable()) return;
      this.lastError = null;
      this.retryIndex = 0;
      this.enterSetup();
      return;
    }
    void this.startApp();
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  // ── 앱 모드 끝내기 ──────────────────────────────────────────

  private async teardownServices(services: AppServices): Promise<void> {
    services.scheduler.clear();
    await ModuleRegistry.getInstance().unloadAll(services);
    await this.deps.releaseDb(services.db);
  }

  private async stopApp(): Promise<void> {
    this.clearRetry();
    tunnelManager.stopIfRunning();
    const services = this.services;
    this.services = null;
    if (services) await this.teardownServices(services);
  }

  /**
   * 앱을 잠깐 멈추고 fn을 실행한 뒤 다시 시작한다 (백업 복원). 그동안 화면·API는 "복원 중"(503)으로 답한다.
   * fn이 실패해도(복원이 되돌려짐) 앱은 다시 시작한다.
   */
  public async runMaintenance<T>(label: string, fn: (connect: () => Promise<DbProvider>) => Promise<T>): Promise<T> {
    if (this.mode !== 'ready') throw new Error('앱이 준비된 상태에서만 할 수 있습니다.');
    this.mode = 'restoring';
    this.handler = createNotReadyApp(this);
    log.warn('api', `앱을 잠깐 멈춥니다 (${label})`);
    await this.stopApp();
    try {
      return await fn(() => this.deps.connectDb());
    } finally {
      try {
        reloadSettings();
      } catch {
        // 설정 오류면 startApp이 오류 모드로 알림
      }
      this.mode = 'starting';
      await this.startApp();
    }
  }

  /** 완전 초기화 뒤: 같은 프로세스에서 설치 모드로 돌아간다 */
  public async resetToSetup(): Promise<void> {
    if (this.startPromise) await this.startPromise.catch(() => undefined);
    this.mode = 'stopping';
    this.handler = createNotReadyApp(this);
    await this.stopApp();
    reloadSettings();
    this.mode = 'setup';
    this.enterSetup();
  }

  /** 종료: 재시도 멈춤, 스케줄러·모듈·터널 정리, DB 연결 닫기 */
  public async shutdown(): Promise<void> {
    this.stopped = true;
    this.clearRetry();
    // 진행 중인 설치가 있으면 끝날 때까지 기다린다 (설치가 설정·설치 표시를 쓰는 도중에 정리하지 않게)
    await this.installer?.whenIdle();
    if (this.startPromise) await this.startPromise.catch(() => undefined);
    this.mode = 'stopping';
    await this.stopApp();
  }

  // ── 상태 (StatusSource) ─────────────────────────────────────

  public status(): SetupStatus {
    const installed = getInstallState().installed;

    if (this.mode === 'setup' || this.mode === 'recovery_needed') {
      // 사용자가 백업에서 installed.lock을 되돌려 놓았으면 재시작 없이 앱 모드로
      if (installed && !this.installer?.inProgress) {
        void this.startApp();
        return { installed, ready: false, state: 'starting' };
      }
      this.refreshEvidence();
      if (this.installer?.inProgress) {
        const step = this.installer.currentStep;
        return {
          installed,
          ready: false,
          state: 'installing',
          setupCodeRequired: true,
          ...(step ? { setupStep: step } : {}),
        };
      }
      if (this.mode === 'recovery_needed') {
        return {
          installed,
          ready: false,
          state: 'recovery_needed',
          setupCodeRequired: true,
          recovery: { evidence: this.evidence, guide: recoveryGuide(this.evidence, getSettings().paths) },
        };
      }
      const secrets = checkJwtSecrets(this.deps.env);
      return { installed, ready: false, state: 'setup', setupCodeRequired: true, ...(secrets ? { secrets } : {}) };
    }

    if (this.mode === 'error' && this.lastError) {
      // "다시 확인"(상태 요청) 때: 설치 표시를 치웠거나 SQLite 파일이 바뀌었으면 기다리지 않고 바로 다시 본다
      if (!installed) {
        this.retryOrSetup();
        if (this.mode !== 'error') return this.status();
      }
      // 데이터 폴더 권한을 고쳤으면 기다리지 않고 바로 다음으로
      if (this.lastError.code === DATA_DIR_NOT_WRITABLE && !this.startPromise && this.deps.checkDataDir().writable) {
        this.retryOrSetup();
        if (this.mode !== 'error') return this.status();
        if (this.startPromise) return { installed, ready: false, state: 'starting' };
      }
      if (this.lastError.code === SQLITE_DATA_MISSING && !this.startPromise) {
        const file = getSettings().sqlitePath.value;
        if (sqliteFileFingerprint(file) !== this.sqliteFingerprint) {
          void this.startApp();
          return { installed, ready: false, state: 'starting' };
        }
      }
      return { installed, ready: false, state: 'error', error: { ...this.lastError } };
    }
    return { installed, ready: this.mode === 'ready', state: this.mode };
  }

  public async dbHealth(): Promise<DbHealth> {
    const db = this.services?.db;
    if (!db || this.mode !== 'ready') return { status: 'not_connected' };
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        db.query('SELECT 1'),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('DB ping timeout'), { code: 'ETIMEDOUT' })), DB_PING_TIMEOUT_MS);
        }),
      ]);
      return { status: 'ok' };
    } catch (err) {
      return { status: 'error', code: classifyDbError(err).code };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
