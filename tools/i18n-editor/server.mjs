// 문구 편집 도구 켜기: pnpm i18n:edit [--port 4178] [--no-open]
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { createApp, TOOL } from './lib/app.mjs';

const HOST = '127.0.0.1';
const TRIES = 10;
const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

const { values } = parseArgs({
  options: { port: { type: 'string', default: '4178' }, 'no-open': { type: 'boolean', default: false } },
});

/** @param {string} url */
function openBrowser(url) {
  if (values['no-open']) return;
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => console.log('브라우저를 열지 못했습니다. 위 주소를 직접 여세요.'));
  child.unref();
}

/** 이 저장소의 편집 도구가 이미 그 포트에 켜져 있는지 @param {number} port */
async function alreadyRunning(port) {
  try {
    const res = await fetch(`http://${HOST}:${port}/api/ping`, { signal: AbortSignal.timeout(1000) });
    const body = await res.json();
    return body.tool === TOOL && body.root === ROOT;
  } catch {
    return false;
  }
}

/** @param {number} port @returns {Promise<boolean>} 포트를 누가 쓰고 있으면 false */
function listen(port) {
  const server = createApp(ROOT);
  return new Promise((resolve, reject) => {
    server.once('error', (/** @type {NodeJS.ErrnoException} */ e) =>
      e.code === 'EADDRINUSE' || e.code === 'EACCES' ? resolve(false) : reject(e),
    );
    server.listen(port, HOST, () => resolve(true));
  });
}

const first = Number(values.port);
if (!Number.isInteger(first) || first < 1 || first > 65535 - TRIES) {
  console.error('포트는 1에서 65525 사이의 수로 적으세요.');
  process.exit(1);
}
let opened = false;
for (let port = first; port < first + TRIES && !opened; port++) {
  const url = `http://${HOST}:${port}`;
  if (await listen(port)) {
    console.log(`\n문구 편집 도구: ${url}\n저장소: ${ROOT}\n\n끄려면 이 창을 닫거나 Ctrl+C 를 누르세요.`);
  } else if (await alreadyRunning(port)) {
    console.log(`이미 켜져 있습니다: ${url}`);
  } else continue;
  openBrowser(url);
  opened = true;
}
if (!opened) {
  console.error(`포트 ${first}~${first + TRIES - 1} 이 모두 쓰이고 있습니다. --port 로 다른 포트를 정하세요.`);
  process.exit(1);
}
