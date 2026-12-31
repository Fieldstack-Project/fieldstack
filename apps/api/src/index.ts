import 'dotenv/config';

import http from 'node:http';
import os from 'node:os';

import { validateEnv } from './config/env';
import { getSettingSources, initSettings, SettingsError } from './config/settings';
import { log } from './middleware/logger';
import { defaultRuntimeDeps, ServerRuntime } from './runtime';
import { getInstallState, getLegacyData } from './setup/mode';
import type { SetupCode } from './setup/setup-code';
import { readAppVersion } from './version';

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

for (const notice of settings.notices) log.warn('config', notice);

log.info('api', `Fieldstack ${readAppVersion()} — bootstrap initialized, env: ${env.NODE_ENV}`);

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

// ── 예전 위치 데이터 알림 (서버는 옮기거나 지우지 않음 — 옮기는 것은 이전 도구 migrate-data) ─
const legacyData = getLegacyData();
if (legacyData.length > 0 && settings.paths.legacyRetired) {
  log.info(
    'config',
    `예전 위치 파일은 이미 데이터 폴더로 옮겼으므로 읽지 않습니다 (기록: ${settings.paths.migrationMarkerFile}). 원본은 남아 있으니 잘 쓰이는지 확인한 뒤 직접 지워도 됩니다.`,
  );
} else if (legacyData.length > 0) {
  log.warn('config', `예전 위치에 데이터가 있습니다. 지우지 마세요 (지금은 그대로 읽기만 합니다):`);
  for (const item of legacyData) log.warn('config', `  ${item.kind}: ${item.path}`);
  log.warn(
    'config',
    `새 데이터 폴더(${settings.paths.root})로 옮기려면 서버를 멈추고 \`pnpm fieldstack migrate-data --dry-run\`으로 미리보기부터 하세요 (원본은 지우거나 바꾸지 않음, README "예전 버전에서 업데이트할 때").`,
  );
}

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

/** 운영용 Docker 이미지 안에서 도는지 (Dockerfile이 FIELDSTACK_RUNTIME=container를 정함) */
const inContainer = process.env['FIELDSTACK_RUNTIME'] === 'container';
const CONTAINER_HINT = '호스트에서 여는 주소는 Docker 포트 게시(Compose의 ports)가 정합니다 — 기본 예제는 http://127.0.0.1:3000 (이 컴퓨터에서만)';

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
  if (inContainer) {
    log.info('api', `컨테이너 안에서 실행 중입니다. ${CONTAINER_HINT}.`);
  } else if (isLoopbackHost(configuredHost)) {
    log.info('api', `이 컴퓨터에서만 접속할 수 있습니다. LAN·Tailscale로 열려면 FIELDSTACK_HOST를 설정하세요 (README 참고).`);
  } else if (isWildcardHost(configuredHost)) {
    log.warn('api', `모든 네트워크 주소에서 접속을 받습니다. 공인 IP에 바로 연결된 컴퓨터라면 방화벽을 확인하세요.`);
  }
}

function printSetupBanner(apiPort: number, isDev: boolean, host: string, setupCode: SetupCode) {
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
  if (inContainer) {
    // 컨테이너 안 주소(172.x 등)는 호스트에서 쓸 수 없으므로 보여 주지 않는다
    lines.push('  ║  호스트에서 → Compose의 ports에 적은 주소'.padEnd(56) + '║');
    lines.push('  ║  (기본 예제: http://127.0.0.1:3000)'.padEnd(56) + '║');
    ips.length = 0;
  } else if (isWildcardHost(host) || isLoopbackHost(host)) {
    lines.push(`  ║  로컬    →  http://127.0.0.1:${frontendPort}`.padEnd(56) + '║');
  }
  for (const ip of ips) {
    lines.push(`  ║  네트워크 →  http://${ip}:${frontendPort}`.padEnd(56) + '║');
  }
  if (!inContainer && ips.length === 0 && isWildcardHost(host)) {
    lines.push('  ║  (네트워크 인터페이스를 감지하지 못했습니다)'.padEnd(56) + '║');
  }
  if (isDev) {
    lines.push('  ╠══════════════════════════════════════════════════════╣');
    lines.push(`  ║  API     →  http://${urlHost(host)}:${apiPort}  (dev only)`.padEnd(56) + '║');
  }
  lines.push('  ╠══════════════════════════════════════════════════════╣');
  lines.push(`  ║  설치 코드 →  ${setupCode.display()}`.padEnd(56) + '║');
  lines.push('  ║  (설치 화면 첫 단계에서 입력 — 서버 주인 확인용)'.padEnd(56) + '║');
  lines.push('  ╚══════════════════════════════════════════════════════╝');
  lines.push('');
  for (const line of lines) {
    // 빈 줄은 스킵하고, 배너 각 줄도 동일한 공통 로그 포맷으로 남긴다.
    if (line.length > 0) {
      log.info('setup', line);
    }
  }
}

// ── 서버 시작 ──────────────────────────────────────────────────
// HTTP 서버는 하나만 띄우고, 요청은 runtime이 지금 모드(설치·시작 중·앱·오류)에 맞는 앱으로 넘긴다.
// 설치가 끝나면 재시작 없이 같은 포트에서 앱 모드(로그인 화면)로 바뀐다.

const installState = getInstallState();
if (installState.location === 'legacy') {
  log.warn('setup', `예전 위치의 설치 표시를 사용합니다: ${installState.lockFile}`);
}

const isDev = env.NODE_ENV !== 'production';
const runtime = new ServerRuntime(
  defaultRuntimeDeps({
    onSetupMode: ({ setupCode }) => {
      if (server.listening) printSetupBanner(settings.port.value, isDev, settings.host.value, setupCode);
      else pendingBanner = setupCode;
    },
  }),
);
let pendingBanner: SetupCode | null = null;

const server = http.createServer(runtime.handle);

server.on('error', (err) => {
  log.error('api', `server error`, err);
  process.exit(1);
});

server.listen(settings.port.value, settings.host.value, () => {
  logListening(server, settings.host.value);
  const addr = server.address();
  if (addr && typeof addr === 'object') runtime.setListenInfo({ address: addr.address, port: addr.port, family: addr.family });
  if (pendingBanner) {
    printSetupBanner(settings.port.value, isDev, settings.host.value, pendingBanner);
    pendingBanner = null;
  }
});

runtime.boot().catch((err) => {
  log.error('api', `startup failed`, err);
  process.exit(1);
});

// ── 종료할 때 정리 ─────────────────────────────────────────────
// 스케줄러·모듈·터널(cloudflared 하위 프로세스)·DB 연결을 정리하고 서버를 닫는다.
let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('api', `shutting down (${signal})…`);
  // 오래 걸리면(열린 SSE 연결 등) 강제로 끈다
  const force = setTimeout(() => {
    server.closeAllConnections();
    process.exit(0);
  }, 5_000);
  force.unref();
  server.close();
  server.closeIdleConnections();
  runtime
    .shutdown()
    .catch((err: unknown) => log.error('api', `shutdown cleanup failed`, err))
    .finally(() => {
      server.close(() => process.exit(0));
      // 이미 닫혔으면 close 콜백이 바로 오지 않을 수 있으므로
      setTimeout(() => process.exit(0), 200).unref();
    });
};

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
