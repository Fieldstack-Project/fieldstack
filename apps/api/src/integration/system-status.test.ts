import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DataDirCheck } from '../config/data-dir-check';
import { setModuleImporterForTest } from '../module-registry';
import { defaultRuntimeDeps } from '../runtime';
import { pgliteProvider } from '../test-support/pglite-db';
import {
  ADMIN,
  createHarness,
  getJson,
  login,
  postComplete,
  sendJson,
  SETUP_CODE,
  waitFor,
  type Harness,
  type Server,
} from '../test-support/runtime-harness';
import { readAppVersion } from '../version';

// ── 관리 상태 화면 (단계 10) ────────────────────────────────────
// 관리자만 보고, 비밀값은 응답·로그 어디에도 없고, 모듈 실패 이유·DB·데이터 폴더·외부 API 상태가 보인다.
// 시작할 때 데이터 폴더에 못 쓰면 설치·앱 시작 전에 멈추고 이유를 알린다.

const USER = { email: 'member@example.test', password: 'Fake-Password-9' };
const FAKE_JWT = 'fake-jwt-secret-0123456789-abcdefghijkl';
const FAKE_REFRESH = 'fake-refresh-secret-0123456789-abcdefgh';
const FAKE_SECRET_KEY = 'fake-secret-box-key-0123456789';
const FAKE_TUNNEL = 'fake-tunnel-token-zyx987';
const FAKE_API_KEY = 'fake-api-key-QWERTY-5678';
const MODULE_SECRET = 'supersecret-in-module-error';

/** 감춰야 하는 값들 (DB 비밀번호·관리자 비밀번호는 'fake-password'로 시작) */
const SECRETS = ['fake-password', FAKE_JWT, FAKE_REFRESH, FAKE_SECRET_KEY, FAKE_TUNNEL, FAKE_API_KEY, MODULE_SECRET, SETUP_CODE];

function expectNoSecrets(text: string): void {
  for (const s of SECRETS) expect(text, `비밀값 "${s}"이 보임`).not.toContain(s);
}

function writeModule(dir: string, name: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, name, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

function manifest(name: string, enabled = true, deps: string[] = []): string {
  return JSON.stringify({ name, version: '1.2.3', displayName: `${name} 모듈`, enabled, dependencies: deps, routes: { frontend: `/${name}`, api: `/api/${name}` } });
}

/** 시험용 모듈 폴더: 정상·깨진 module.json·불러오다 실패·파일 없음·꺼짐·의존 모듈 없음 */
function makeModules(dir: string): void {
  writeModule(dir, 'good', {
    'module.json': manifest('good'),
    'backend/index.js': "exports.createRouter = () => (req, res) => res.json({ ok: true, module: 'good' });\n",
    'backend/migrations/001_good.sql': 'CREATE TABLE IF NOT EXISTS good_items (id INTEGER PRIMARY KEY, label TEXT);\n',
  });
  writeModule(dir, 'brokenjson', { 'module.json': '{ "name": "brokenjson", enabled: true' });
  writeModule(dir, 'brokenload', {
    'module.json': manifest('brokenload'),
    'backend/index.js': `throw new Error('cannot reach postgres://mod:${MODULE_SECRET}@127.0.0.1:5432/x');\n`,
  });
  writeModule(dir, 'nofiles', { 'module.json': manifest('nofiles') });
  writeModule(dir, 'offmod', { 'module.json': manifest('offmod', false) });
  writeModule(dir, 'needy', {
    'module.json': manifest('needy', true, ['missing-dep']),
    'backend/index.js': 'exports.createRouter = () => (req, res) => res.json({ ok: true });\n',
  });
}

let h: Harness;
let s: Server;
let modulesDir: string;
let adminToken: string;
let userToken: string;
let logs: string[];
const savedEnv: Record<string, string | undefined> = {};

function captureLogs(): () => void {
  const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ''}` : String(a))).join(' '));
    }),
  );
  return () => spies.forEach((sp) => sp.mockRestore());
}

/**
 * vitest(vite-node)는 경로에 공백이 있는 file:// URL(%20)을 못 불러온다 (Node 자체는 됨).
 * 임시 폴더 경로에 공백이 있을 때만 시험 모듈(CommonJS)을 Node require로 불러온다 — CI(공백 없음)는 실제 import 경로를 탄다.
 */
function useRequireImporterIfNeeded(dir: string): void {
  if (!/\s/.test(dir)) return;
  const req = createRequire(__filename);
  setModuleImporterForTest((file) => Promise.resolve().then(() => req(file) as unknown));
}

async function startWithModules(extra: Parameters<Harness['start']>[0] = {}): Promise<Server> {
  return h.start({ modulesDir, loadModules: defaultRuntimeDeps({ modulesDir }).loadModules, ...extra });
}

describe('관리 상태 화면', () => {
  let restoreLogs: () => void;

  beforeEach(async () => {
    logs = [];
    restoreLogs = captureLogs();
    for (const k of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'ENCRYPTION_KEY']) savedEnv[k] = process.env[k];
    process.env['JWT_SECRET'] = FAKE_JWT;
    process.env['JWT_REFRESH_SECRET'] = FAKE_REFRESH;
    process.env['ENCRYPTION_KEY'] = FAKE_SECRET_KEY;
    h = await createHarness();
    h.setEnv('JWT_SECRET', FAKE_JWT);
    h.setEnv('JWT_REFRESH_SECRET', FAKE_REFRESH);
    h.setEnv('ENCRYPTION_KEY', FAKE_SECRET_KEY);
    modulesDir = path.join(h.tmp, 'modules');
    makeModules(modulesDir);
    useRequireImporterIfNeeded(modulesDir);
    s = await startWithModules();
    await postComplete(s.url);
    const services = s.runtime.appServices!;
    await services.userAuth.createUser(USER.email, USER.password, false, false);
    adminToken = (await login(s.url, ADMIN.email, ADMIN.password))!;
    userToken = (await login(s.url, USER.email, USER.password))!;
    expect(adminToken).toBeTruthy();
    expect(userToken).toBeTruthy();
  });

  afterEach(async () => {
    await h.cleanup();
    restoreLogs();
    setModuleImporterForTest(null);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const GUARDED: [string, string, unknown][] = [
    ['GET', '/admin/system/status', undefined],
    ['GET', '/admin/integrations', undefined],
    ['PATCH', '/admin/integrations/frankfurter', { paused: true }],
    ['PUT', '/admin/integrations/frankfurter/key', { key: FAKE_API_KEY }],
    ['DELETE', '/admin/integrations/frankfurter/key', {}],
    ['POST', '/admin/integrations/frankfurter/check', {}],
    ['POST', '/core/exchange-rates/refresh', { from: 'USD', to: 'KRW', date: '2026-12-01' }],
  ];

  it.each(GUARDED)('%s %s — 일반 사용자 403, 로그인 안 하면 401', async (method, pathname, body) => {
    const call = (token?: string) =>
      method === 'GET' ? getJson(s.url, pathname, token) : sendJson(s.url, method, pathname, body, token ? { token } : {});
    expect((await call(userToken)).status).toBe(403);
    expect((await call()).status).toBe(401);
    expect((await call('not-a-real-token')).status).toBe(401);
  });

  it('관리자는 한 화면에서 버전·실행 환경·데이터 폴더·DB·모듈 실패 이유·외부 API를 본다 — 비밀값은 응답·로그에 없음', async () => {
    const services = s.runtime.appServices!;
    // 비밀값 넣기: 터널 토큰, 키가 필요한 시험용 연동
    expect((await sendJson(s.url, 'PUT', '/admin/tunnel/config', { mode: 'named', token: FAKE_TUNNEL, pin: ADMIN.pin }, { token: adminToken })).status).toBe(200);
    services.integrations.register({ id: 'keyed', name: '시험용 키 API', description: '시험', usedBy: '시험', keyMode: 'required' });
    services.integrations.register({ id: 'unkeyed', name: '안 쓰는 API', description: '시험', usedBy: '시험', keyMode: 'required' });
    const putKey = await sendJson(s.url, 'PUT', '/admin/integrations/keyed/key', { key: FAKE_API_KEY, pin: ADMIN.pin }, { token: adminToken });
    expect(putKey.status).toBe(200);
    expect(putKey.body.data).toMatchObject({ key: { set: true, hint: '••••5678' } });

    const res = await getJson(s.url, '/admin/system/status', adminToken);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expectNoSecrets(text);

    const d = res.body.data as unknown as {
      summary: { level: string; problems: { level: string; area: string; message: string }[] };
      app: { version: string; node: string; mode: string };
      runtime: { kind: { kind: string }; user: { name: string | null; isRoot: boolean | null }; listen: { address: string; port: number } | null; trustProxy: { value: string } };
      dataDir: { path: string; writable: boolean; disk: unknown; usage: { totalBytes: number } };
      db: { provider: string; health: { status: string }; location: Record<string, unknown>; migrations: { scope: string; applied: number; total: number; pending: string[] }[]; serverVersion: string | null };
      backups: { feature: string; recent: unknown[]; lastSuccess: unknown; schedule: { enabled: boolean; nextRun: string | null } };
      modules: { name: string; state: string; failure: { stage: string; message: string } | null; missingDependencies: string[]; migrations: { applied: number; total: number } }[];
      integrations: { items: { id: string; state: string; key: { hint: string | null } }[] };
      tunnel: { hasToken: boolean };
      settings: { key: string; value: string }[];
    };
    expect(d.app.version).toBe(readAppVersion());
    expect((await getJson(s.url, '/health')).body).toMatchObject({ version: readAppVersion() });
    expect(d.app.mode).toBe('ready');
    expect(d.runtime.listen).toMatchObject({ address: '127.0.0.1', port: Number(new URL(s.url).port) });
    expect(d.runtime.user.name).toBeTruthy();
    expect(d.runtime.trustProxy.value).toBe('off');
    expect(['direct', 'container', 'systemd']).toContain(d.runtime.kind.kind);
    expect(d.dataDir.path).toBe(h.dataDir);
    expect(d.dataDir.writable).toBe(true);
    expect(d.dataDir.usage.totalBytes).toBeGreaterThan(0);
    expect(d.db.provider).toBe('postgres');
    expect(d.db.health.status).toBe('ok');
    expect(d.db.location).toEqual({ kind: 'postgres', host: '127.0.0.1', port: '5432', database: 'fs_test' });
    expect(d.db.serverVersion).toBeTruthy();
    const core = d.db.migrations.find((m) => m.scope === 'core')!;
    expect(core.pending).toEqual([]);
    expect(core.applied).toBe(core.total);
    expect(core.total).toBeGreaterThanOrEqual(10);
    expect(d.backups.feature).toBe('available');
    expect(d.backups.lastSuccess).toBeNull();
    expect(d.backups.schedule.enabled).toBe(true);
    expect(d.backups.schedule.nextRun).toBeTruthy();

    const mod = (n: string) => d.modules.find((m) => m.name === n)!;
    expect(mod('good')).toMatchObject({ state: 'loaded', migrations: { applied: 1, total: 1 } });
    expect(mod('brokenjson')).toMatchObject({ state: 'failed', failure: { stage: 'manifest' } });
    expect(mod('brokenload')).toMatchObject({ state: 'failed', failure: { stage: 'load' } });
    expect(mod('brokenload').failure!.message).toContain('mod:***@127.0.0.1');
    expect(mod('nofiles')).toMatchObject({ state: 'failed', failure: { stage: 'files' } });
    expect(mod('offmod').state).toBe('disabled');
    expect(mod('needy')).toMatchObject({ state: 'loaded', missingDependencies: ['missing-dep'] });
    expect(d.summary.level).toBe('warn');
    expect(d.summary.problems.filter((p) => p.area === 'modules').length).toBeGreaterThanOrEqual(4);

    // 키를 넣지 않은 선택 연동은 "안내" — 이것만으로 서버 상태가 "주의"가 되지 않는다
    const noKey = d.summary.problems.filter((p) => p.area === 'integrations');
    expect(noKey.map((p) => [p.level, p.message])).toEqual([['info', '외부 연동 "안 쓰는 API": API 키가 없습니다.']]);

    const keyed = d.integrations.items.find((i) => i.id === 'keyed')!;
    expect(keyed.key.hint).toBe('••••5678');
    expect(d.integrations.items.find((i) => i.id === 'frankfurter')).toMatchObject({ state: 'unused' });
    expect(d.tunnel.hasToken).toBe(true);
    expect(d.settings.find((r) => r.key === 'JWT_SECRET')?.value).toBe('(설정됨)');
    expect(d.settings.find((r) => r.key === 'ENCRYPTION_KEY')?.value).toBe('(설정됨)');

    // 깨진 모듈이 있어도 앱은 돌고, 정상 모듈은 응답한다
    expect(s.runtime.currentMode).toBe('ready');
    expect((await getJson(s.url, '/api/good', adminToken)).body).toMatchObject({ ok: true });

    // 다른 관리자 응답에도 비밀값 없음
    expectNoSecrets(JSON.stringify((await getJson(s.url, '/admin/integrations', adminToken)).body));
    expectNoSecrets(JSON.stringify((await getJson(s.url, '/admin/settings/sources', adminToken)).body));
    expectNoSecrets(JSON.stringify((await getJson(s.url, '/admin/tunnel/config', adminToken)).body));
    // 키는 DB에도 암호문으로만
    const row = await h.pg.query<{ key_ciphertext: string }>("SELECT key_ciphertext FROM integrations WHERE id = 'keyed'");
    expect(row.rows[0]!.key_ciphertext).not.toContain(FAKE_API_KEY);
    // 로그(이 시험 동안 나온 모든 콘솔 출력)에도 없음
    expectNoSecrets(logs.join('\n'));
  });

  it('모듈을 꺼도 데이터는 남는다 (사용자별 끄기·module.json 끄기 → 다시 켜면 그대로)', async () => {
    const adminId = (await h.pg.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [ADMIN.email])).rows[0]!.id;
    await h.pg.query("INSERT INTO good_items (id, label) VALUES (1, '남아야 함')");
    await h.pg.query('INSERT INTO user_modules (user_id, module_name, enabled) VALUES ($1, $2, false)', [adminId, 'good']);

    const status = async () => {
      const r = await getJson(s.url, '/admin/system/status', adminToken);
      return (r.body.data as unknown as { modules: { name: string; state: string; usersDisabled: number; migrations: { applied: number } }[] }).modules.find((m) => m.name === 'good')!;
    };
    expect(await status()).toMatchObject({ state: 'loaded', usersDisabled: 1 });

    writeModule(modulesDir, 'good', { 'module.json': manifest('good', false) });
    const off = await sendJson(s.url, 'POST', '/core/modules/reload', {}, { token: adminToken });
    expect(off.body.data).toMatchObject({ removed: ['good'] });
    expect(await status()).toMatchObject({ state: 'disabled', migrations: { applied: 1 } });
    expect((await h.pg.query('SELECT label FROM good_items')).rows).toEqual([{ label: '남아야 함' }]);

    writeModule(modulesDir, 'good', { 'module.json': manifest('good', true) });
    expect((await sendJson(s.url, 'POST', '/core/modules/reload', {}, { token: adminToken })).body.data).toMatchObject({ added: ['good'] });
    expect((await status()).state).toBe('loaded');
    expect((await h.pg.query('SELECT label FROM good_items')).rows).toEqual([{ label: '남아야 함' }]);
  });

  it('다른 연동에 딸린 것들은 스위치 하나로 함께 켜고 끈다 — 따로 꺼 둔 값은 누르기 전까지 그대로, 한도는 하나만', async () => {
    const services = s.runtime.appServices!;
    const def = (id: string, within?: string) => ({ id, name: id, description: '시험', usedBy: '시험', keyMode: 'none' as const, ...(within ? { within } : {}) });
    for (const d of [def('parent'), def('inner-a', 'parent'), def('inner-b', 'parent')]) services.integrations.register(d);
    const patch = (id: string, body: unknown) => sendJson(s.url, 'PATCH', `/admin/integrations/${id}`, body, { token: adminToken });
    const now = async () => {
      const items = (await getJson(s.url, '/admin/integrations', adminToken)).body.data as unknown as { integrations: { id: string; within: string | null; paused: boolean; limit: { count: number | null } }[] };
      return Object.fromEntries(items.integrations.filter((i) => /^(parent|inner-)/.test(i.id)).map((i) => [i.id, [i.within, i.paused, i.limit.count]]));
    };
    try {
      // 예전 화면에서 하나만 멈춰 둔 상태
      await services.integrations.update('inner-a', { paused: true });
      expect(await now()).toEqual({ parent: [null, false, null], 'inner-a': ['parent', true, null], 'inner-b': ['parent', false, null] });
      expect((await patch('inner-b', { limit: 5 })).status).toBe(200);
      expect(await now()).toMatchObject({ 'inner-a': ['parent', true, null], 'inner-b': ['parent', false, 5] });

      expect((await patch('inner-a', { paused: true })).status).toBe(200);
      expect(await now()).toEqual({ parent: [null, false, null], 'inner-a': ['parent', true, null], 'inner-b': ['parent', true, 5] });
      await patch('inner-b', { paused: false });
      expect(await now()).toEqual({ parent: [null, false, null], 'inner-a': ['parent', false, null], 'inner-b': ['parent', false, 5] });
      // 본래 연동을 꺼도 딸린 것은 그대로
      await patch('parent', { paused: true });
      expect(await now()).toMatchObject({ parent: [null, true, null], 'inner-a': ['parent', false, null] });
    } finally {
      for (const id of ['parent', 'inner-a', 'inner-b']) services.integrations.unregister(id);
    }
  });

  it('외부 API 한도를 넘으면 그 연동만 멈춘다 — 저장된 환율은 계속 쓰고, 외부로 요청하지 않음', async () => {
    const outbound: string[] = [];
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith('http://127.0.0.1')) {
        outbound.push(url);
        return Promise.reject(new Error('외부 요청 금지 (시험)'));
      }
      return realFetch(input, init);
    });
    try {
      const patch = await sendJson(s.url, 'PATCH', '/admin/integrations/frankfurter', { limit: 0, period: 'day' }, { token: adminToken });
      expect(patch.status).toBe(200);
      expect(patch.body.data).toMatchObject({ state: 'limited', limit: { count: 0, period: 'day' } });

      const blocked = await getJson(s.url, '/core/exchange-rates?from=USD&to=KRW&date=2026-12-01', userToken);
      expect(blocked.status).toBe(429);
      expect(blocked.body['code']).toBe('INTEGRATION_LIMIT');
      expect(outbound).toEqual([]);

      await h.pg.query("INSERT INTO exchange_rates (rate_date, base, target, rate, source) VALUES ('2026-12-02', 'USD', 'KRW', 1400.5, 'frankfurter')");
      const cached = await getJson(s.url, '/core/exchange-rates?from=USD&to=KRW&date=2026-12-02', userToken);
      expect(cached.status).toBe(200);
      expect(cached.body.data).toMatchObject({ rate: 1400.5 });

      // 앱의 나머지는 그대로
      expect((await getJson(s.url, '/api/good', userToken)).status).toBe(200);

      // 멈춤도 그 연동만
      await sendJson(s.url, 'PATCH', '/admin/integrations/frankfurter', { limit: null, paused: true }, { token: adminToken });
      const paused = await getJson(s.url, '/core/exchange-rates?from=USD&to=JPY&date=2026-12-01', userToken);
      expect(paused.status).toBe(503);
      expect(paused.body['code']).toBe('INTEGRATION_PAUSED');

      // 다시 켜면 요청을 보내고(시험에서는 실패), 실패는 기록된다
      await sendJson(s.url, 'PATCH', '/admin/integrations/frankfurter', { paused: false }, { token: adminToken });
      const failed = await getJson(s.url, '/core/exchange-rates?from=USD&to=JPY&date=2026-12-01', userToken);
      expect(failed.status).toBe(500);
      expect(outbound.length).toBe(1);
      const report = await getJson(s.url, '/admin/system/status', adminToken);
      const fr = (report.body.data as unknown as { integrations: { items: { id: string; state: string; usage: { requests: number; failures: number; blocked: number } }[] } }).integrations.items.find((i) => i.id === 'frankfurter')!;
      expect(fr).toMatchObject({ state: 'error', usage: { requests: 1, failures: 1, blocked: 2 } });

      // 키를 쓰지 않는 연동에 키를 넣으려 하면 거절
      expect((await sendJson(s.url, 'PUT', '/admin/integrations/frankfurter/key', { key: FAKE_API_KEY }, { token: adminToken })).status).toBe(400);
      expect((await sendJson(s.url, 'PATCH', '/admin/integrations/nope', { paused: true }, { token: adminToken })).status).toBe(404);
    } finally {
      spy.mockRestore();
    }
  });

  it('실행 중 DB가 끊기면 상태 화면 대신 공개 /health가 DB 오류를 알린다 (관리자 확인에도 DB가 필요)', async () => {
    await s.runtime.appServices!.db.disconnect();
    const health = await getJson(s.url, '/health');
    expect(health.body).toMatchObject({ status: 'degraded', db: { status: 'error' } });
    const res = await getJson(s.url, '/admin/system/status', adminToken);
    expect(res.status).toBe(500);
    expectNoSecrets(JSON.stringify(res.body));
  });

  it('실행 중 데이터 폴더에 못 쓰게 되면 상태 화면이 오류와 할 일을 보여 준다', async () => {
    await s.close();
    let writable = true;
    const check = (): DataDirCheck =>
      writable
        ? { root: h.dataDir, writable: true, problems: [], checkedAt: new Date().toISOString() }
        : { root: h.dataDir, writable: false, problems: [{ path: h.dataDir, code: 'EACCES' }], checkedAt: new Date().toISOString() };
    s = await startWithModules({ checkDataDir: check });
    await waitFor(() => s.runtime.currentMode === 'ready');
    adminToken = (await login(s.url, ADMIN.email, ADMIN.password))!;
    writable = false;
    const res = await getJson(s.url, '/admin/system/status', adminToken);
    const d = res.body.data as unknown as { dataDir: { writable: boolean; problems: { code: string; text: string }[] }; summary: { level: string; problems: { area: string; hint?: string }[] } };
    expect(d.dataDir.writable).toBe(false);
    expect(d.dataDir.problems[0]).toMatchObject({ code: 'EACCES', text: '권한 없음' });
    expect(d.summary.level).toBe('error');
    expect(d.summary.problems[0]).toMatchObject({ area: 'data' });
    expect(d.summary.problems[0]!.hint).toContain('FIELDSTACK_DATA_DIR');
  });
});

describe('시작할 때 데이터 폴더 쓰기 확인', () => {
  let restoreLogs: () => void;

  beforeEach(async () => {
    logs = [];
    restoreLogs = captureLogs();
    h = await createHarness();
  });

  afterEach(async () => {
    await h.cleanup();
    restoreLogs();
  });

  function fakeCheck(state: { writable: boolean }) {
    return (): DataDirCheck =>
      state.writable
        ? { root: h.dataDir, writable: true, problems: [], checkedAt: new Date().toISOString() }
        : { root: h.dataDir, writable: false, problems: [{ path: h.dataDir, code: 'EACCES' }], checkedAt: new Date().toISOString() };
  }

  it('설치 전: 못 쓰면 설치 화면·설치 API를 열지 않고 이유를 알림 → 고치면 재시작 없이 설치 화면', async () => {
    const state = { writable: false };
    const server = await h.start({ checkDataDir: fakeCheck(state) });
    const st = await getJson(server.url, '/setup/status');
    expect(st.body.data).toMatchObject({ installed: false, state: 'error', error: { code: 'DATA_DIR_NOT_WRITABLE', retryable: true } });
    expect(String((st.body.data as { error: { hint: string } }).error.hint)).toContain('권한');
    expect((await getJson(server.url, '/health')).body).toMatchObject({ status: 'degraded', mode: 'error' });
    expect((await getJson(server.url, '/health/ready')).status).toBe(503);
    // 설치 API는 "이미 설치됨"(409)이 아니라 "준비 안 됨"(503)
    const opts = await getJson(server.url, '/setup/db/options');
    expect(opts.status).toBe(503);
    const complete = await sendJson(server.url, 'POST', '/setup/complete', {}, { setupCode: SETUP_CODE });
    expect(complete.status).toBe(503);
    expect(fs.existsSync(path.join(h.dataDir, 'setup-state.json'))).toBe(false);
    // 시작 로그에 이유와 할 일 (한 번만)
    const joined = logs.join('\n');
    expect(joined).toContain('DATA_DIR_NOT_WRITABLE');
    expect(joined).toContain('데이터 폴더에 쓸 수 없습니다');
    expect(joined.split('시작을 멈춤').length - 1).toBe(1);

    state.writable = true;
    const after = await getJson(server.url, '/setup/status');
    expect(after.body.data).toMatchObject({ installed: false, state: 'setup' });
    const done = await postComplete(server.url);
    expect(done.events.at(-1)?.status).toBe('done');
  });

  it('설치 후: 못 쓰면 앱을 시작하지 않고(DB도 열지 않음), 고치면 재시작 없이 로그인', async () => {
    const first = await h.start();
    await postComplete(first.url);
    await first.close();

    const state = { writable: false };
    let connects = 0;
    const server = await h.start({
      checkDataDir: fakeCheck(state),
      connectDb: async () => {
        connects += 1;
        const p = pgliteProvider(h.pg);
        await p.connect();
        return p;
      },
    });
    expect(server.runtime.currentMode).toBe('error');
    expect(connects).toBe(0);
    expect((await getJson(server.url, '/setup/status')).body.data).toMatchObject({ installed: true, state: 'error', error: { code: 'DATA_DIR_NOT_WRITABLE' } });
    expect((await sendJson(server.url, 'POST', '/auth/login', { email: ADMIN.email, password: ADMIN.password })).status).toBe(503);

    state.writable = true;
    await getJson(server.url, '/setup/status'); // "다시 확인"
    await waitFor(() => server.runtime.currentMode === 'ready');
    expect(await login(server.url, ADMIN.email, ADMIN.password)).toBeTruthy();
    expect(server.runtime.startCount).toBe(1);
  });

  it('실제 폴더: 데이터 폴더 자리에 파일이 있으면 멈추고, 치우면 설치 화면', async () => {
    fs.writeFileSync(h.dataDir, 'not a folder');
    const server = await h.start();
    const st = await getJson(server.url, '/setup/status');
    expect(st.body.data).toMatchObject({ state: 'error', error: { code: 'DATA_DIR_NOT_WRITABLE' } });
    expect(String((st.body.data as { error: { detail: string } }).error.detail)).toContain(h.dataDir);
    fs.rmSync(h.dataDir);
    expect((await getJson(server.url, '/setup/status')).body.data).toMatchObject({ state: 'setup' });
  });
});
