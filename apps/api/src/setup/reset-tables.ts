import fs from 'node:fs';
import path from 'node:path';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

// ── 초기화가 지우는 표 ─────────────────────────────────────────
//
// 완전 초기화: 모듈 표(가계부·구독 등 모듈 마이그레이션이 만든 표) → Core 표 → _migrations.
//   데이터 폴더의 파일(업로드한 영수증 등)과 예전 위치 파일은 지우지 않는다.
// 부분 초기화: 공유 링크와 공유 링크 열람 기록만 비운다.

/**
 * Core 표 (FK 의존성 역순).
 * user_modules가 users를 참조하므로 users보다 먼저 지워야 한다 (빠뜨리면 PostgreSQL에서 users 삭제가
 * 실패해 예전 계정이 남고, 다시 설치할 때 관리자가 둘이 될 수 있었다).
 */
export const CORE_TABLES = [
  'audit_log',
  'notification_prefs',
  'notifications',
  'user_modules',
  'storage_moves',
  'storage_files',
  'storage_rules',
  'storage_backends',
  'integration_usage',
  'integrations',
  'scheduler_logs',
  'exchange_rates',
  'shared_link_logs',
  'shared_links',
  'system_settings',
  'password_recovery_tokens',
  'totp_challenges',
  'totp_credentials',
  'passkeys',
  'oidc_identities',
  'sessions',
  'invite_links',
  'admin_pin',
  'auth_attempts',
  'users',
] as const;

/** 모든 마이그레이션 기록 (Core·모듈) — 맨 마지막에 지운다 */
const MIGRATIONS_TABLE = '_migrations';

/** 부분 초기화가 비우는 표 */
export const PARTIAL_RESET_TABLES = ['shared_link_logs', 'shared_links'] as const;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CREATE_TABLE = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?/gi;

/**
 * 모듈 폴더의 마이그레이션(.sql)에서 CREATE TABLE 이름을 모은다.
 * 켜져 있지 않은 모듈도 본다 (예전에 켜서 표가 만들어졌을 수 있음).
 * 지우는 순서: 모듈마다 만든 순서의 반대 (같은 모듈 안 FK — 예: 구독 이력 → 구독).
 */
export function findModuleTables(modulesDir: string): { module: string; tables: string[] }[] {
  if (!fs.existsSync(modulesDir)) return [];
  const result: { module: string; tables: string[] }[] = [];
  const core = new Set<string>([...CORE_TABLES, MIGRATIONS_TABLE]);
  for (const entry of fs.readdirSync(modulesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(modulesDir, entry.name, 'backend', 'migrations');
    if (!fs.existsSync(dir)) continue;
    const tables: string[] = [];
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = fs.readFileSync(path.join(dir, file), 'utf-8').replace(/--[^\n]*/g, '');
      for (const m of sql.matchAll(CREATE_TABLE)) {
        const name = m[1]!;
        if (IDENTIFIER.test(name) && !core.has(name) && !tables.includes(name)) tables.push(name);
      }
    }
    if (tables.length > 0) result.push({ module: entry.name, tables: tables.reverse() });
  }
  return result;
}

export interface DropResult {
  dropped: string[];
  failed: { table: string; error: string }[];
}

/**
 * 완전 초기화용: 모듈 표 → Core 표 → _migrations 순서로 DROP TABLE IF EXISTS.
 * 하나가 실패해도 나머지는 계속하고, 실패한 표를 돌려준다.
 */
export async function dropAllTables(db: DbProvider, modulesDir: string): Promise<DropResult> {
  const order = [
    ...findModuleTables(modulesDir).flatMap((m) => m.tables),
    ...CORE_TABLES,
    MIGRATIONS_TABLE,
  ];
  const result: DropResult = { dropped: [], failed: [] };
  for (const table of order) {
    try {
      await db.query(`DROP TABLE IF EXISTS "${table}"`);
      result.dropped.push(table);
    } catch (err) {
      result.failed.push({ table, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
