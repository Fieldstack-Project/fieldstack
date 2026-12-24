#!/usr/bin/env node
// 기능 모듈(modules/*)을 배포본(apps/api/dist/modules)에 넣는다.
//
// - backend/*.ts → JS로 변환 (tsconfig.modules.json, 형 검사 없이 변환만 — 형 검사는 pnpm typecheck 가 함, 단계 14)
//   빌드 시간을 줄이려고 여기서는 --noCheck로 변환만 한다.
// - module.json, backend/migrations/*.sql 복사
//
// 실행 시 src/modules-dir.ts가 dist/modules가 있으면 그쪽을 읽는다.
// 프런트엔드(frontend/)는 apps/web 번들에 들어가므로 여기서 다루지 않는다.

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const apiDir = join(__dirname, '..');
const modulesSrc = join(apiDir, '..', '..', 'modules');
const modulesDest = join(apiDir, 'dist', 'modules');

rmSync(modulesDest, { recursive: true, force: true });

if (!existsSync(modulesSrc)) {
  console.warn(`[fieldstack] No modules directory at ${modulesSrc}, skipping`);
  process.exit(0);
}

const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');
const tsc = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.modules.json', '--noCheck'], {
  cwd: apiDir,
  stdio: 'inherit',
});
if (tsc.status !== 0) {
  console.error('[fieldstack] Failed to compile module backends');
  process.exit(tsc.status ?? 1);
}

const names = [];
for (const entry of readdirSync(modulesSrc, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const srcDir = join(modulesSrc, entry.name);
  const manifest = join(srcDir, 'module.json');
  if (!existsSync(manifest)) continue;

  const destDir = join(modulesDest, entry.name);
  mkdirSync(destDir, { recursive: true });
  cpSync(manifest, join(destDir, 'module.json'));

  const migrations = join(srcDir, 'backend', 'migrations');
  if (existsSync(migrations)) {
    cpSync(migrations, join(destDir, 'backend', 'migrations'), { recursive: true });
  }
  names.push(entry.name);
}

console.log(`[fieldstack] Modules built to dist/modules: ${names.join(', ') || '(none)'}`);
