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
      'db_connect', 'db_check', 'db_migrate', 'admin_create', 'config_save', 'lock_write', 'app_start', 'session',
    ]);
    expect((await getJson(s.url, '/auth/me', r.events.at(-1)!.session!.tokens.accessToken)).status).toBe(200);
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
  }, 20_000); // 설치·재시작·완전 초기화·다시 설치를 한 번에 — 전체 시험을 함께 돌리면 5초를 넘길 때가 있음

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

// 설치 표시는 있는데 SQLite 데이터가 없을 때: 빈 DB를 새로 만들지 않고 멈춘다.
// 리눅스 설치·Docker는 DB_PROVIDER=sqlite 환경변수로 같은 runtime 경로를 탄다 → 두 방식 모두 확인.
describe.each([
  { label: '설정 파일로 SQLite', env: false },
  { label: '환경변수 DB_PROVIDER=sqlite (리눅스·Docker)', env: true },
])('설치 표시 있음 + SQLite 데이터 없음 — $label', ({ env }) => {
  const dbFile = () => path.join(h.dataDir, 'db', 'fieldstack.db');
  const aside = () => path.join(h.tmp, 'aside');
  /** DB 파일(과 -wal·-shm)을 옆으로 치운다 */
  const moveDbAway = () => {
    fs.mkdirSync(aside(), { recursive: true });
    for (const f of fs.readdirSync(path.dirname(dbFile()))) {
      fs.renameSync(path.join(path.dirname(dbFile()), f), path.join(aside(), f));
    }
  };
  const restoreDb = () => {
    for (const f of fs.readdirSync(path.dirname(dbFile()))) fs.rmSync(path.join(path.dirname(dbFile()), f));
    for (const f of fs.readdirSync(aside())) fs.renameSync(path.join(aside(), f), path.join(path.dirname(dbFile()), f));
  };
  // 자동 재시도는 길게 — "다시 확인"(상태 요청)으로 바로 넘어가는지 본다
  const startSlowRetry = () => h.start({ ...sqliteDeps(), retryDelaysMs: [60_000] });

  async function installThenStop(): Promise<void> {
    if (env) h.setEnv('DB_PROVIDER', 'sqlite');
    const s = await h.start(sqliteDeps());
    const r = await postComplete(s.url, { admin: ADMIN, db: SQLITE_INPUT });
    expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
    await s.close();
  }

  async function expectDataMissing(url: string): Promise<void> {
    const status = await getJson(url, '/setup/status');
    expect(status.body.data).toMatchObject({ installed: true, ready: false, state: 'error' });
    const error = status.body.data?.['error'] as { code: string; hint: string; detail: string };
    expect(error.code).toBe('SQLITE_DATA_MISSING');
    expect(error.detail).toBe(dbFile());
    expect(error.hint).toContain('migrate-data');
    expect((await getJson(url, '/health/ready')).status).toBe(503);
    // 새 관리자 등록은 막힘 (설치 마법사가 열리지 않음)
    const again = await postComplete(url, { admin: { ...ADMIN, email: 'intruder@example.test' }, db: SQLITE_INPUT });
    expect(again.status).toBe(409);
    // 설치 표시·설정은 그대로
    expect(fs.existsSync(path.join(h.dataDir, 'installed.lock'))).toBe(true);
    expect(fs.existsSync(path.join(h.dataDir, 'fieldstack.config.json'))).toBe(true);
  }

  it('파일이 없으면 빈 DB를 만들지 않고 멈추고, 파일을 되돌리면 재시작 없이 로그인된다', async () => {
    await installThenStop();
    moveDbAway();

    const s = await startSlowRetry();
    await expectDataMissing(s.url);
    expect(fs.existsSync(dbFile())).toBe(false); // 빈 DB 파일을 만들지 않음
    expect(s.runtime.startCount).toBe(0);

    restoreDb();
    await getJson(s.url, '/setup/status'); // "다시 확인"
    await waitFor(() => s.runtime.currentMode === 'ready');
    expect(await login(s.url, ADMIN.email, ADMIN.password)).toBeTruthy();
    expect(await login(s.url, 'intruder@example.test', ADMIN.password)).toBeNull();
    expect(s.runtime.startCount).toBe(1);
  });

  it('계정·설치 기록이 없는 빈 DB 파일도 같은 처리, 되돌리면 재시작 없이 로그인된다', async () => {
    await installThenStop();
    moveDbAway();
    fs.writeFileSync(dbFile(), ''); // 빈 파일

    const s = await startSlowRetry();
    await expectDataMissing(s.url);
    expect((await getJson(s.url, '/setup/status')).body.data?.['state']).toBe('error'); // 그대로면 그대로
    // 마이그레이션도 돌리지 않음 (빈 DB에 표를 만들지 않음)
    const { SqliteProvider } = await import('@fieldstack/core');
    const probe = new SqliteProvider({ connectionString: dbFile() });
    await probe.connect();
    expect(await probe.query("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
    await probe.disconnect();

    restoreDb();
    await getJson(s.url, '/setup/status');
    await waitFor(() => s.runtime.currentMode === 'ready');
    expect(await login(s.url, ADMIN.email, ADMIN.password)).toBeTruthy();
  });

  it('의도한 새 설치: 설치 표시와 설정 파일을 치우면 설치 화면이 열린다', async () => {
    await installThenStop();
    moveDbAway();
    const s = await startSlowRetry();
    await expectDataMissing(s.url);

    // 설치 표시만 치우면 설정 파일의 설치 기록 때문에 "복구 필요"로 막힘
    fs.renameSync(path.join(h.dataDir, 'installed.lock'), path.join(aside(), 'installed.lock'));
    expect((await getJson(s.url, '/setup/status')).body.data?.['state']).toBe('recovery_needed');
    fs.renameSync(path.join(h.dataDir, 'fieldstack.config.json'), path.join(aside(), 'fieldstack.config.json'));
    expect((await getJson(s.url, '/setup/status')).body.data?.['state']).toBe('setup');

    const r = await postComplete(s.url, { admin: { ...ADMIN, email: 'fresh@example.test' }, db: SQLITE_INPUT });
    expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
    expect(await login(s.url, 'fresh@example.test', ADMIN.password)).toBeTruthy();
  });
});
