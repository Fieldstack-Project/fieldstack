import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { getSettings } from '../config/settings';
import { defaultRuntimeDeps } from '../runtime';
import {
  ADMIN,
  createHarness,
  getJson,
  login,
  postComplete,
  sendJson,
  waitFor,
  type Harness,
} from '../test-support/runtime-harness';

// SQLite로 새 설치 → 로그인 → 재시작 뒤 로그인 → 완전 초기화 → 다시 설치.
// (단계 5 전에는 Core 마이그레이션 문법 문제로 SQLite 설치가 되지 않았다.)

const SQLITE_INPUT = { provider: 'sqlite' as const, sqlitePath: 'db/fieldstack.db' };

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.cleanup();
});

/**
 * PGlite 대신 실제 SQLite 연결을 쓴다. 설치 마법사는 운영과 같은 openSetupDb,
 * 앱 모드는 설정(데이터 루트 기준 SQLite 경로)으로 연다 (테스트 env는 process.env가 아니라서 getDb 대신).
 */
function sqliteDeps() {
  const real = defaultRuntimeDeps();
  return {
    openSetupDb: real.openSetupDb,
    connectDb: async (): Promise<DbProvider> => {
      const settings = getSettings();
      expect(settings.dbProvider.value).toBe('sqlite');
      const { SqliteProvider } = await import('@fieldstack/core');
      const db = new SqliteProvider({ connectionString: settings.sqlitePath.value });
      await db.connect();
      return db;
    },
    releaseDb: async (db: DbProvider) => db.disconnect(),
  };
}

describe('SQLite 설치', () => {
  it('설치 → 로그인 → 재시작 뒤에도 같은 계정 → 완전 초기화 → 다시 설치', async () => {
    const s = await h.start(sqliteDeps());
    const r = await postComplete(s.url, { admin: ADMIN, db: SQLITE_INPUT });
    expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
    expect(r.events.filter((e) => e.status === 'done').map((e) => e.step)).toEqual([
      'db_connect', 'db_check', 'db_migrate', 'admin_create', 'config_save', 'lock_write', 'app_start',
    ]);
    expect(fs.existsSync(path.join(h.dataDir, 'db', 'fieldstack.db'))).toBe(true);
    expect((await getJson(s.url, '/health/ready')).status).toBe(200);

    const loginRes = await sendJson(s.url, 'POST', '/auth/login', { email: ADMIN.email, password: ADMIN.password });
    expect(loginRes.status).toBe(200);
    // BOOLEAN 열이 0/1이 아니라 true/false로 나온다
    expect(loginRes.body.data).toMatchObject({ type: 'session', isAdmin: true, isTempPassword: false });
    const token = (loginRes.body.data as { tokens: { accessToken: string } }).tokens.accessToken;

    const users = await getJson(s.url, '/admin/users', token);
    expect(users.status).toBe(200);
    expect(JSON.stringify(users.body)).toContain('"isAdmin":true');

    // 관리자 PIN 확인 (시도 제한 표 auth_attempts 포함)
    expect((await sendJson(s.url, 'POST', '/admin/verify-pin', { pin: '0000' }, { token })).status).toBe(403);
    expect((await sendJson(s.url, 'POST', '/admin/verify-pin', { pin: ADMIN.pin }, { token })).status).toBe(200);

    await s.close();

    // 재시작: 같은 데이터 루트·같은 SQLite 파일
    const s2 = await h.start(sqliteDeps());
    expect(s2.runtime.currentMode).toBe('ready');
    const token2 = await login(s2.url, ADMIN.email, ADMIN.password);
    expect(token2).toBeTruthy();

    // 완전 초기화 (SQLite에서 표 지우기) → 설치 화면 → 다시 설치
    const reset = await sendJson(s2.url, 'POST', '/admin/factory-reset', { pin: ADMIN.pin }, { token: token2! });
    expect(reset.status).toBe(200);
    expect((reset.body.data as { failedTables?: string[] } | undefined)?.failedTables ?? []).toEqual([]);
    await waitFor(() => s2.runtime.currentMode === 'setup');
    const again = await postComplete(s2.url, { admin: { ...ADMIN, email: 'fresh@example.test' }, db: SQLITE_INPUT });
    expect(again.events.filter((e) => e.status === 'error')).toEqual([]);
    expect(await login(s2.url, 'fresh@example.test', ADMIN.password)).toBeTruthy();
    expect(await login(s2.url, ADMIN.email, ADMIN.password)).toBeNull();
  });

  it('기존 데이터가 있는 SQLite 파일로는 새 관리자를 만들지 않는다', async () => {
    const s = await h.start(sqliteDeps());
    await postComplete(s.url, { admin: ADMIN, db: SQLITE_INPUT });
    await s.close();
    fs.rmSync(path.join(h.dataDir, 'installed.lock'));

    const s2 = await h.start(sqliteDeps());
    await waitFor(() => s2.runtime.currentMode === 'recovery_needed' || s2.runtime.currentMode === 'setup');
    const r = await postComplete(s2.url, { admin: { ...ADMIN, email: 'intruder@example.test' }, db: SQLITE_INPUT });
    const code = r.json?.['code'] ?? r.events.find((e) => e.status === 'error')?.code;
    expect(code).toBe('EXISTING_DATA');
  });
});
