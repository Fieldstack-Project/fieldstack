#!/usr/bin/env node
// apps/api 빌드 시 Core SQL 마이그레이션 파일을 dist에 복사
// 실행 시 app.ts가 path.join(__dirname, 'migrations', 'core')에서 읽으므로
// src/migrations/core → dist/migrations/core 로 복사한다.

import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const src = join(__dirname, '..', 'src', 'migrations', 'core');
const dest = join(__dirname, '..', 'dist', 'migrations', 'core');

if (!existsSync(src)) {
  console.error(`[fieldstack] Core migrations not found at ${src}`);
  process.exit(1);
}

mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });
console.log('[fieldstack] Core migrations copied to dist/migrations/core');
