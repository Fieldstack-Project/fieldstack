import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import type express from 'express';

import type { AppServices } from './app';
import type { BackendRouteRegistration, DependencyIssue, ModuleManifest } from './loader';
import { log } from './middleware/logger';
import { sanitizeErrorMessage } from './setup/db-errors';

// ── ModuleRecord ──────────────────────────────────────────────

export interface ModuleRecord {
  /** module.json의 name (또는 디렉터리 이름 폴백) */
  name: string;
  /** Express 라우터가 마운트될 경로 (예: /api/ledger) */
  basePath: string;
  /** module.json 전체 manifest */
  manifest: ModuleManifest;
  router: express.Router;
  /** 모듈이 내보낸 정리 함수 (backend/index의 `shutdown`) — 앱 모드를 끝낼 때 부름 */
  shutdown?: (services: AppServices) => void | Promise<void>;
}

/** 모듈을 올리지 못한 이유 (관리 상태 화면) */
export interface ModuleFailure {
  name: string;
  /** manifest: module.json · files: backend 파일 없음 · migrate: 마이그레이션 · load: 불러오기·라우터 */
  stage: 'manifest' | 'files' | 'migrate' | 'load';
  message: string;
  at: string;
}

// ── ModuleRegistry 싱글턴 ─────────────────────────────────────
//
// Express의 app.use()로 고정 마운트한 라우터는 런타임에 제거할 수 없다.
// 대신 단일 디스패처 미들웨어를 app.use()에 한 번만 등록하고,
// 실제 라우팅은 매 요청마다 레지스트리 Map을 참조해 처리한다.
//
// ┌─────────────────────────────────────────────────────┐
// │  app.use(registry.dispatcher())  ← 한 번만 등록     │
// │                                                     │
// │  req → dispatcher → Map.get(basePath) → router      │
// └─────────────────────────────────────────────────────┘
//
// register() / unregister() 로 Map을 갱신하면 서버 재시작 없이 즉시 반영된다.

export class ModuleRegistry {
  private static _instance: ModuleRegistry | null = null;

  /** basePath → ModuleRecord */
  private readonly modules = new Map<string, ModuleRecord>();
  /** 모듈 이름 → 마지막 실패 */
  private readonly failures = new Map<string, ModuleFailure>();
  private dependencyIssues: DependencyIssue[] = [];

  private constructor() {}

  public static getInstance(): ModuleRegistry {
    if (!ModuleRegistry._instance) {
      ModuleRegistry._instance = new ModuleRegistry();
    }
    return ModuleRegistry._instance;
  }

  // ── 등록 / 해제 ────────────────────────────────────────────

  public register(record: ModuleRecord): void {
    this.modules.set(record.basePath, record);
    log.success('registry', `module "${record.name}" mounted at ${record.basePath}`);
  }

  public unregister(basePath: string): boolean {
    const record = this.modules.get(basePath);
    if (!record) return false;
    this.modules.delete(basePath);
    log.info('registry', `module "${record.name}" unregistered (${basePath})`);
    return true;
  }

  /**
   * 모든 모듈을 내린다 (앱 모드 종료·완전 초기화). 모듈마다 shutdown()이 있으면 불러서
   * 스케줄 작업·이벤트 구독을 정리한다. 한 모듈이 실패해도 나머지는 계속 내린다.
   */
  public async unloadAll(services: AppServices): Promise<void> {
    for (const record of Array.from(this.modules.values())) {
      try {
        await record.shutdown?.(services);
      } catch (err) {
        log.error('registry', `module "${record.name}" shutdown failed`, err);
      }
      this.unregister(record.basePath);
    }
  }

  // ── 실패 기록 (관리 상태 화면) ─────────────────────────────
  // 비밀값이 섞이지 않게 메시지의 연결 문자열 비밀번호는 가린다.

  public recordFailure(name: string, stage: ModuleFailure['stage'], err: unknown): void {
    const raw = err instanceof Error ? err.message : String(err);
    this.failures.set(name, { name, stage, message: sanitizeErrorMessage(raw).slice(0, 500), at: new Date().toISOString() });
  }

  public clearFailure(name: string): void {
    this.failures.delete(name);
  }

  public clearFailures(): void {
    this.failures.clear();
  }

  public listFailures(): ModuleFailure[] {
    return Array.from(this.failures.values());
  }

  public setDependencyIssues(issues: DependencyIssue[]): void {
    this.dependencyIssues = issues;
  }

  public listDependencyIssues(): DependencyIssue[] {
    return [...this.dependencyIssues];
  }

  /** 현재 등록된 모듈 목록 (읽기 전용 복사본) */
  public list(): ModuleRecord[] {
    return Array.from(this.modules.values());
  }

  // ── 디스패처 미들웨어 ────────────────────────────────────────
  //
  // 매 요청마다 등록된 basePath를 순회하여 일치하는 라우터로 위임한다.
  // basePath가 req.path의 접두사인 경우에만 해당 라우터를 호출한다.

  public dispatcher(): express.RequestHandler {
    return (req, res, next) => {
      for (const record of this.modules.values()) {
        const base = record.basePath.endsWith('/')
          ? record.basePath
          : record.basePath + '/';

        if (req.path === record.basePath || req.path.startsWith(base)) {
          // sub-path를 라우터에 전달하기 위해 url 재작성.
          // Express 5 / router 패키지에서 req.path는 req.url 파생 getter이므로
          // req.url만 변경하면 req.path가 자동으로 갱신된다.
          const originalUrl = req.url;

          req.url = req.url.slice(record.basePath.length) || '/';

          record.router(req, res, (err?: unknown) => {
            req.url = originalUrl;
            next(err);
          });
          return;
        }
      }
      next();
    };
  }
}

// ── 모듈 로더 (디스크 → 레지스트리 등록) ─────────────────────

/** 모듈 backend 파일을 불러오는 방법 (기본: file:// URL로 import — Windows에서도 동작) */
type ModuleImporter = (file: string) => Promise<unknown>;
const defaultImporter: ModuleImporter = (file) => import(pathToFileURL(file).href);
let importModule: ModuleImporter = defaultImporter;

/** 시험용: 모듈 불러오는 방법 바꾸기 (null이면 기본으로) */
export function setModuleImporterForTest(fn: ModuleImporter | null): void {
  importModule = fn ?? defaultImporter;
}

interface ModuleRouterModule {
  default?: express.Router;
  shutdown?: (services: AppServices) => void | Promise<void>;
  // createRouter는 동기 또는 비동기 모두 허용 (모듈 마이그레이션 등 async 초기화 지원)
  createRouter?: (services: AppServices) => express.Router | Promise<express.Router>;
}

/**
 * registrations 목록을 순회해 각 모듈의 backend/index.{ts,js}를 로드하고
 * ModuleRegistry에 등록한다. 기존 mountModuleRouters()를 대체한다.
 */
export async function loadModulesIntoRegistry(
  registrations: BackendRouteRegistration[],
  manifests: ModuleManifest[],
  modulesDir: string,
  services: AppServices,
): Promise<void> {
  const registry = ModuleRegistry.getInstance();
  const manifestMap = new Map(manifests.map((m) => [m.name, m]));

  if (registrations.length === 0) {
    log.warn('registry', `no enabled modules found`);
    return;
  }

  for (const reg of registrations) {
    if (!reg.apiBasePath) {
      log.warn('registry', `module "${reg.moduleName}" has no apiBasePath, skipping`);
      continue;
    }

    // 라우터 파일 탐색: backend/index.ts (dev) → backend/index.js (prod)
    const baseDir = path.join(modulesDir, reg.moduleName, 'backend');
    const candidatePaths = [
      path.join(baseDir, 'index.ts'),
      path.join(baseDir, 'index.js'),
    ];

    const routerFile = candidatePaths.find((p) => fs.existsSync(p));
    if (!routerFile) {
      log.warn('registry', `module "${reg.moduleName}" has no backend router at ${baseDir}/index.{ts,js}`);
      registry.recordFailure(reg.moduleName, 'files', `backend/index.ts·index.js가 없습니다 (${baseDir})`);
      continue;
    }

    let stage: ModuleFailure['stage'] = 'migrate';
    try {
      // apps/api는 @fieldstack/core에 접근 가능하므로 여기서 마이그레이션 실행
      const migrationsDir = path.join(modulesDir, reg.moduleName, 'backend', 'migrations');
      if (fs.existsSync(migrationsDir)) {
        const { FileMigrationRunner } = await import('@fieldstack/core');
        const runner = new FileMigrationRunner(services.db, reg.moduleName, migrationsDir);
        await runner.run();
        log.info('registry', `migrations applied for module "${reg.moduleName}"`);
      }

      stage = 'load';
      // 절대 경로는 file:// URL로 바꿔 import 해야 Windows에서도 동작한다.
      const mod = (await importModule(routerFile)) as ModuleRouterModule;
      let router: express.Router | undefined;

      if (typeof mod.createRouter === 'function') {
        // async createRouter도 지원
        router = await Promise.resolve(mod.createRouter(services));
      } else if (mod.default) {
        router = mod.default;
      }

      if (!router) {
        log.warn('registry', `module "${reg.moduleName}" has no default export or createRouter`);
        registry.recordFailure(reg.moduleName, 'load', 'backend가 createRouter나 default 라우터를 내보내지 않습니다.');
        continue;
      }

      const manifest = manifestMap.get(reg.moduleName);
      if (!manifest) continue; // scanBackendModules를 거친 manifests에 반드시 존재해야 함

      registry.register({
        name: reg.moduleName,
        basePath: reg.apiBasePath,
        manifest,
        router,
        ...(typeof mod.shutdown === 'function' ? { shutdown: mod.shutdown } : {}),
      });
      registry.clearFailure(reg.moduleName);
    } catch (err) {
      log.error('registry', `failed to load module "${reg.moduleName}"`, err);
      registry.recordFailure(reg.moduleName, stage, err);
    }
  }
}

/**
 * 모듈 디렉터리를 재스캔하여 레지스트리를 갱신한다.
 * - 새로 추가된 모듈: 등록
 * - 삭제/비활성화된 모듈: 해제
 * - 이미 등록된 모듈: 변경 없음 (라우터 핫리로드 미지원)
 */
export async function reloadModules(
  modulesDir: string,
  services: AppServices,
): Promise<{ added: string[]; removed: string[] }> {
  const { loadModulesFromDisk, scanModuleEntries, buildBackendRouteRegistrations, validateModuleDependencies } =
    await import('./loader/index.js');

  const entries = await loadModulesFromDisk(modulesDir);
  const { manifests, invalid } = scanModuleEntries(entries);
  const registrations = buildBackendRouteRegistrations(manifests);

  const registry = ModuleRegistry.getInstance();
  for (const bad of invalid) registry.recordFailure(bad.name, 'manifest', bad.error);
  registry.setDependencyIssues(validateModuleDependencies(manifests));
  const currentPaths = new Set(registry.list().map((r: ModuleRecord) => r.basePath));
  const newPaths = new Set(
    registrations.map((r: BackendRouteRegistration) => r.apiBasePath).filter(Boolean),
  );

  // 제거된 모듈 해제
  const removed: string[] = [];
  for (const existing of registry.list()) {
    if (!newPaths.has(existing.basePath)) {
      registry.unregister(existing.basePath);
      removed.push(existing.name);
    }
  }
  // 더는 켜져 있지 않은 모듈의 예전 실패는 지운다 (깨진 module.json은 위에서 다시 남김)
  const stillEnabled = new Set(manifests.map((m: ModuleManifest) => m.name));
  const invalidNames = new Set(invalid.map((i: { name: string }) => i.name));
  for (const f of registry.listFailures()) {
    if (!stillEnabled.has(f.name) && !invalidNames.has(f.name)) registry.clearFailure(f.name);
  }

  // 새 모듈 등록
  const toAdd = registrations.filter(
    (r: BackendRouteRegistration) => r.apiBasePath && !currentPaths.has(r.apiBasePath),
  );
  await loadModulesIntoRegistry(toAdd, manifests, modulesDir, services);
  // 실제로 올라간 것만 "추가"로 센다 (실패한 모듈은 실패 기록으로 — 관리 상태 화면)
  const nowLoaded = new Set(registry.list().map((r: ModuleRecord) => r.name));
  const added = toAdd.map((r: BackendRouteRegistration) => r.moduleName).filter((n: string) => nowLoaded.has(n));

  return { added, removed };
}
