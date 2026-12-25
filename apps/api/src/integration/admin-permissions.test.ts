import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ADMIN,
  countUsers,
  createHarness,
  getJson,
  login,
  postComplete,
  sendJson,
  type Harness,
  type Server,
} from '../test-support/runtime-harness';

// 관리자 API 권한 (단계 4): 초기화·터널·PIN·공유 링크 설정은 관리자만.
// 터널 설정 조회는 저장된 토큰을 돌려주지 않는다.

let h: Harness;
let s: Server;
let adminToken: string;
let userToken: string;

const USER = { email: 'member@example.test', password: 'Fake-Password-9' };

beforeEach(async () => {
  h = await createHarness();
  s = await h.start();
  await postComplete(s.url);
  const services = s.runtime.appServices!;
  await services.userAuth.createUser(USER.email, USER.password, false, false);
  await services.whitelist.addRule({ type: 'email', value: USER.email, enabled: true });
  adminToken = (await login(s.url, ADMIN.email, ADMIN.password))!;
  userToken = (await login(s.url, USER.email, USER.password))!;
  expect(adminToken).toBeTruthy();
  expect(userToken).toBeTruthy();
});

afterEach(async () => {
  await h.cleanup();
});

const GUARDED: [method: string, pathname: string, body: unknown][] = [
  ['POST', '/admin/factory-reset', { pin: ADMIN.pin }],
  ['POST', '/admin/partial-reset', { pin: ADMIN.pin }],
  ['POST', '/admin/verify-pin', { pin: ADMIN.pin }],
  ['POST', '/admin/change-pin', { currentPin: ADMIN.pin, newPin: '9182' }],
  ['GET', '/admin/tunnel/status', undefined],
  ['GET', '/admin/tunnel/config', undefined],
  ['PUT', '/admin/tunnel/config', { mode: 'named', token: 'fake-tunnel-token' }],
  ['POST', '/admin/tunnel/start', {}],
  ['POST', '/admin/tunnel/stop', {}],
  ['PATCH', '/core/share/settings', { enabled: true }],
];

async function call(method: string, pathname: string, body: unknown, token?: string) {
  if (method === 'GET') return getJson(s.url, pathname, token);
  return sendJson(s.url, method, pathname, body, token ? { token } : {});
}

describe('관리자 API 권한', () => {
  it.each(GUARDED)('%s %s — 일반 사용자는 PIN을 알아도 403, 로그인 안 하면 401', async (method, pathname, body) => {
    const asUser = await call(method, pathname, body, userToken);
    expect(asUser.status).toBe(403);
    const anonymous = await call(method, pathname, body);
    expect(anonymous.status).toBe(401);
  });

  it('일반 사용자의 초기화 시도 뒤에도 설치·데이터·PIN이 그대로', async () => {
    await call('POST', '/admin/factory-reset', { pin: ADMIN.pin }, userToken);
    await call('POST', '/admin/change-pin', { currentPin: ADMIN.pin, newPin: '9182' }, userToken);
    expect(s.runtime.currentMode).toBe('ready');
    expect(fs.existsSync(path.join(h.dataDir, 'installed.lock'))).toBe(true);
    expect(await countUsers(h.pg)).toBe(2);
    expect(await s.runtime.appServices!.adminPin.verifyPin(ADMIN.pin)).toBe(true);
    const shared = await h.pg.query<{ value: string }>(
      "SELECT value FROM system_settings WHERE key = 'shared_links_enabled'",
    );
    expect(shared.rows[0]?.value).toBe('false');
  });

  it('관리자라도 초기화는 PIN이 맞아야 한다', async () => {
    const wrong = await call('POST', '/admin/factory-reset', { pin: '0000' }, adminToken);
    expect(wrong.status).toBe(403);
    const partial = await call('POST', '/admin/partial-reset', { pin: '0000' }, adminToken);
    expect(partial.status).toBe(403);
    expect(s.runtime.currentMode).toBe('ready');
    expect(await countUsers(h.pg)).toBe(2);

    const ok = await call('POST', '/admin/partial-reset', { pin: ADMIN.pin }, adminToken);
    expect(ok.status).toBe(200);
  });

  it('관리자는 공유 링크 설정을 바꿀 수 있다 (기본값은 꺼짐)', async () => {
    const before = await getJson(s.url, '/core/share/settings', adminToken);
    expect(before.body.data?.['enabled']).toBe(false);
    const patch = await call('PATCH', '/core/share/settings', { enabled: true }, adminToken);
    expect(patch.status).toBe(200);
  });
});

describe('터널 설정 토큰 가림', () => {
  it('조회는 토큰 대신 hasToken만 주고, 토큰 없이 저장하면 기존 토큰을 지키며, 파일은 데이터 루트에', async () => {
    const put = await call('PUT', '/admin/tunnel/config', { mode: 'named', token: 'fake-tunnel-token-123', pin: ADMIN.pin }, adminToken);
    expect(put.status).toBe(200);
    expect(JSON.stringify(put.body)).not.toContain('fake-tunnel-token-123');

    const got = await getJson(s.url, '/admin/tunnel/config', adminToken);
    expect(got.body.data).toEqual({ mode: 'named', token: '', hasToken: true });
    expect(JSON.stringify(got.body)).not.toContain('fake-tunnel-token-123');

    // 화면이 모드만 바꿔 저장 (토큰 칸 비움) → 저장된 토큰 유지
    await call('PUT', '/admin/tunnel/config', { mode: 'quick', token: '', pin: ADMIN.pin }, adminToken);
    await call('PUT', '/admin/tunnel/config', { mode: 'named', pin: ADMIN.pin }, adminToken);
    const file = path.join(h.dataDir, 'tunnel.config.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8')) as { mode: string; token: string };
    expect(saved).toEqual({ mode: 'named', token: 'fake-tunnel-token-123' });
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });
});
