import 'dotenv/config';

import http from 'node:http';
import os from 'node:os';

import { validateEnv } from './config/env';
import { getSettingSources, initSettings, SettingsError } from './config/settings';
import {
  createApp,
  createAppWithPublicRouter,
  createSetupApp,
  finalizeApp,
  initDb,
  initServices,
  runMigrations,
} from './app';
import { log } from './middleware/logger';
import {
  buildBackendRouteRegistrations,
  loadModulesFromDisk,
  scanBackendModules,
  validateModuleDependencies,
} from './loader';
import { loadModulesIntoRegistry } from './module-registry';
import { resolveModulesDir } from './modules-dir';
import { getInstallState, getLegacyData } from './setup/mode';

// ── 설정 읽기: 환경변수 > 설정 파일(<데이터 루트>/fieldstack.config.json) > 기본값 ─
// (config/settings.ts가 유일하게 설정 파일을 읽고 process.env에 반영하는 곳)
let settings: ReturnType<typeof initSettings>;
try {
  settings = initSettings();
} catch (err) {
  if (err instanceof SettingsError) {
    for (const issue of err.issues) log.error('config', issue);
    process.exit(1);
  }
  throw err;
}

// ── 환경변수 검증 (누락·오류 시 즉시 종료) ────────────────────
const env = validateEnv(process.env);

log.info('api', `bootstrap initialized — env: ${env.NODE_ENV}`);

// ── 설정 출처 표시 (웹에서 못 바꾸는 값) ──────────────────────
const SOURCE_LABEL = { env: '환경변수', file: '설정 파일', default: '기본값' } as const;
for (const row of getSettingSources()) {
  log.info('config', `${row.key} = ${row.value}  (${SOURCE_LABEL[row.source]}${row.source === 'env' ? ` ${row.envName}` : ''})`);
}
if (settings.configFile.path) {
  log.info('config', `설정 파일: ${settings.configFile.path}`);
}
if (settings.configFile.error) {
  log.warn('config', `설정 파일을 읽지 못해 무시합니다: ${settings.configFile.error}`);
}

// ── 예전 위치 데이터 알림 (옮기거나 지우지 않음 — 이전 도구는 6단계) ─
const legacyData = getLegacyData();
if (legacyData.length > 0) {
  log.warn('config', `예전 위치에 데이터가 있습니다. 지우지 마세요 (지금은 그대로 읽기만 합니다):`);
  for (const item of legacyData) log.warn('config', `  ${item.kind}: ${item.path}`);
}
// 모듈 폴더: 빌드본은 dist/modules, 개발은 저장소 루트 modules/ (modules-dir.ts)
const MODULES_DIR = resolveModulesDir();

// ── 네트워크 인터페이스 IP 수집 ────────────────────────────────

function getLocalIPs(): string[] {
  const ips: string[] = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces ?? []) {
      // IPv4이고 루프백(127.x)이 아닌 것만
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

// 0.0.0.0·:: 처럼 모든 주소에서 받는 경우
function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** 실제로 듣는 주소를 로그에 남긴다 (server.address() 기준). */
function logListening(server: http.Server, configuredHost: string): void {
  const addr = server.address();
  const actual =
    addr && typeof addr === 'object' ? `${urlHost(addr.address)}:${addr.port}` : String(addr);
  const source = settings.host.source;
  log.success('api', `listening on http://${actual}  (주소 출처: ${SOURCE_LABEL[source]})`);
  if (isLoopbackHost(configuredHost)) {
    log.info('api', `이 컴퓨터에서만 접속할 수 있습니다. LAN·Tailscale로 열려면 FIELDSTACK_HOST를 설정하세요 (README 참고).`);
  } else if (isWildcardHost(configuredHost)) {
    log.warn('api', `모든 네트워크 주소에서 접속을 받습니다. 공인 IP에 바로 연결된 컴퓨터라면 방화벽을 확인하세요.`);
  }
}

function printSetupBanner(apiPort: number, isDev: boolean, host: string) {
  // 듣는 주소가 루프백이면 다른 기기 주소는 안내하지 않는다.
  const ips = isWildcardHost(host) ? getLocalIPs() : isLoopbackHost(host) ? [] : [host];
  // 개발 모드: Vite dev server(5173)가 프론트엔드를 서빙하므로 해당 포트를 안내
  // 프로덕션: API 서버가 직접 프론트엔드까지 서빙하므로 apiPort를 안내
  const frontendPort = isDev ? 5173 : apiPort;

  const lines: string[] = [
    '',
    '  ╔══════════════════════════════════════════════════════╗',
    '  ║         Fieldstack — 설치 마법사 모드               ║',
    '  ╠══════════════════════════════════════════════════════╣',
    '  ║  아래 주소 중 하나를 브라우저에서 열어 설치를       ║',
    '  ║  진행해 주세요.                                      ║',
    '  ╠══════════════════════════════════════════════════════╣',
  ];
  if (isWildcardHost(host) || isLoopbackHost(host)) {
    lines.push(`  ║  로컬    →  http://127.0.0.1:${frontendPort}`.padEnd(56) + '║');
  }
  for (const ip of ips) {
    lines.push(`  ║  네트워크 →  http://${ip}:${frontendPort}`.padEnd(56) + '║');
  }
  if (ips.length === 0 && isWildcardHost(host)) {
    lines.push('  ║  (네트워크 인터페이스를 감지하지 못했습니다)'.padEnd(56) + '║');
  }
  if (isDev) {
    lines.push('  ╠══════════════════════════════════════════════════════╣');
    lines.push(`  ║  API     →  http://${urlHost(host)}:${apiPort}  (dev only)`.padEnd(56) + '║');
  }
  lines.push('  ╚══════════════════════════════════════════════════════╝');
  lines.push('');
  for (const line of lines) {
    // 빈 줄은 스킵하고, 배너 각 줄도 동일한 공통 로그 포맷으로 남긴다.
    if (line.length > 0) {
      log.info('setup', line);
    }
  }
}

// ── Setup 모드 ─────────────────────────────────────────────────
// installed.lock 없을 때 → Setup 마법사만 서빙
async function startSetup() {
  log.warn('api', `SETUP MODE — installation wizard active`);
  const app = createSetupApp();
  finalizeApp(app);
  const server = http.createServer(app);
  server.listen(settings.port.value, settings.host.value, () => {
    logListening(server, settings.host.value);
    printSetupBanner(settings.port.value, env.NODE_ENV !== 'production', settings.host.value);
  });
  process.once('SIGINT', () => { server.close(() => process.exit(0)); });
  process.once('SIGTERM', () => { server.close(() => process.exit(0)); });
}

// ── 앱 모드 ────────────────────────────────────────────────────
// DB 초기화 → 마이그레이션 → 서비스 초기화 → 모듈 로드 → 서버 시작
async function startApp() {
  let services: Awaited<ReturnType<typeof initServices>> | undefined;

  if (env.DB_PROVIDER === 'postgres' && env.DATABASE_URL) {
    log.info('db', `connecting (postgres)…`);
    const db = await initDb();
    log.info('db', `running migrations…`);
    await runMigrations(db);
    services = await initServices(db);
    log.success('db', `postgres ready`);
  } else if (env.DB_PROVIDER === 'sqlite') {
    log.info('db', `connecting (sqlite)…`);
    const db = await initDb();
    log.info('db', `running migrations…`);
    await runMigrations(db);
    services = await initServices(db);
    log.success('db', `sqlite ready`);
  }

  let app;
  if (services) {
    const { getSharedLinkRenderer } = await import('@fieldstack/core');
    app = createAppWithPublicRouter(services, getSharedLinkRenderer);
  } else {
    // DB 미설정 — 헬스체크만 동작
    app = createApp();
  }

  // ── 모듈 라우터 마운트 ──────────────────────────────────────
  if (services) {
    const moduleEntries = await loadModulesFromDisk(MODULES_DIR);
    const manifests = await scanBackendModules(moduleEntries);

    const depIssues = validateModuleDependencies(manifests);
    if (depIssues.length > 0) {
      log.warn('loader', `dependency issues detected`);
      for (const issue of depIssues) {
        log.warn('loader', `  "${issue.moduleName}" missing: ${issue.missingDependencies.join(', ')}`);
      }
    }

    const registrations = buildBackendRouteRegistrations(manifests);
    const enabledCount = manifests.filter((m) => m.enabled).length;
    log.info('loader', `loading ${enabledCount} module(s)…`);
    await loadModulesIntoRegistry(registrations, manifests, MODULES_DIR, services);
    log.success('loader', `${enabledCount} module(s) mounted`);
  }

  // ── Error handler (반드시 모든 라우트 등록 후 마지막) ────────
  finalizeApp(app);

  const server = http.createServer(app);

  server.listen(settings.port.value, settings.host.value, () => {
    logListening(server, settings.host.value);
  });

  // ── Graceful shutdown ─────────────────────────────────────────
  const shutdown = () => {
    log.info('api', `shutting down…`);
    if (services) {
      services.scheduler.stopAll();
    }
    server.close(() => {
      if (services) {
        services.db.disconnect().finally(() => process.exit(0));
      } else {
        process.exit(0);
      }
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

// ── 진입점 ──────────────────────────────────────────────────────
const installState = getInstallState();
if (installState.location === 'legacy') {
  log.warn('setup', `예전 위치의 설치 표시를 사용합니다: ${installState.lockFile}`);
}
const shouldSetup = !installState.installed;

const boot = shouldSetup ? startSetup : startApp;

boot().catch((err) => {
  log.error('api', `startup failed`, err);
  process.exit(1);
});
