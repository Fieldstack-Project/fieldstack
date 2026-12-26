import { authenticator } from 'otplib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { runLocalAdminReset } from '../cli/mode1-local-reset';
import { getSettings } from '../config/settings';
import { defaultRuntimeDeps } from '../runtime';
import { LAST_LOGIN_METHOD_MESSAGE } from '../security/auth-policy';
import { PASSKEY_CHALLENGE_TTL_MS } from '../security/passkeys';
import {
  ADMIN,
  createHarness,
  DB_INPUT,
  postComplete,
  type Harness,
  type Server,
} from '../test-support/runtime-harness';
import { SoftAuthenticator } from '../test-support/soft-authenticator';

// 5부 F5 ② 패스키 로그인 (단계 19-②): 등록·로그인, 챌린지, 복제 의심, 꺼진 계정, 잠김 방지, 2단계 인증 요구, 본인 확인, 주소.

const MEMBER = { email: 'member@example.test', password: 'Member-Pass-2026!' };

let h: Harness;
let s: Server;
/** 브라우저가 연 주소 (localhost) */
let origin: string;

beforeEach(async () => {
  h = await createHarness();
  s = await h.start();
  origin = s.url.replace('127.0.0.1', 'localhost');
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await h.cleanup();
});

interface Reply {
  status: number;
  body: Record<string, unknown> & { data?: Record<string, unknown> };
}
interface CallOptions {
  token?: string;
  body?: unknown;
  /** 본인 확인 증표 */
  identity?: string;
  /** 관리자 PIN 증표 */
  pin?: string;
  headers?: Record<string, string>;
}

async function call(method: string, pathname: string, o: CallOptions = {}): Promise<Reply> {
  const res = await fetch(`${origin}${pathname}`, {
    method,
    headers: {
      Origin: origin,
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      ...(o.identity ? { 'X-Identity-Token': o.identity } : {}),
      ...(o.pin ? { 'X-Admin-Pin-Token': o.pin } : {}),
      ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...o.headers,
    },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Reply['body'] };
}

async function passwordLogin(email: string, password: string): Promise<string> {
  const r = await call('POST', '/auth/login', { body: { email, password } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.data as { tokens: { accessToken: string } }).tokens.accessToken;
}

async function install(db: unknown = DB_INPUT): Promise<string> {
  const r = await postComplete(s.url, { admin: ADMIN, db });
  expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
  return passwordLogin(ADMIN.email, ADMIN.password);
}

async function pinGrant(token: string): Promise<string> {
  const r = await call('POST', '/admin/pin/verify', { token, body: { pin: ADMIN.pin } });
  return (r.body.data as { token: string }).token;
}

/** 보안 탭 저장 (PIN 포함) */
const policy = (token: string, body: Record<string, unknown>) =>
  call('PUT', '/admin/security', { token, body: { ...body, pin: ADMIN.pin } });

async function createUser(
  adminToken: string,
  email = MEMBER.email,
  isAdmin = false,
): Promise<string> {
  const r = await call('POST', '/admin/users', {
    token: adminToken,
    body: { email, isAdmin, addToWhitelist: true, pin: ADMIN.pin },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const { userId, inviteToken } = r.body.data as { userId: string; inviteToken: string };
  const set = await call('POST', '/auth/password/recovery/confirm', {
    body: { token: inviteToken, newPassword: MEMBER.password },
  });
  expect(set.status).toBe(200);
  return userId;
}

async function identity(token: string, body: unknown): Promise<string> {
  const r = await call('POST', '/auth/passkey/confirm', { token, body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.data as { token: string }).token;
}

type Options = {
  challengeId: string;
  options: { challenge: string; rp: { id?: string }; user: { id: string } };
};

async function registerPasskey(token: string, confirmWith: unknown, name = '시험 기기') {
  const device = new SoftAuthenticator();
  const grant = await identity(token, confirmWith);
  const start = await call('POST', '/auth/passkey/register/options', { token, identity: grant });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  const { challengeId, options } = start.body.data as unknown as Options;
  const response = device.create(options, { origin });
  const done = await call('POST', '/auth/passkey/register/verify', {
    token,
    identity: grant,
    body: { challengeId, response, name },
  });
  expect(done.status, JSON.stringify(done.body)).toBe(201);
  return { device, id: (done.body.data as { passkey: { id: string } }).passkey.id, grant };
}

async function passkeyAssertion(
  device: SoftAuthenticator,
  soft: { origin?: string; userVerified?: boolean } = {},
) {
  const start = await call('POST', '/auth/passkey/login/options');
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  const { challengeId, options } = start.body.data as unknown as Options;
  return { challengeId, response: device.get(options, { origin, ...soft }) };
}

const passkeyLogin = async (
  device: SoftAuthenticator,
  soft: { origin?: string; userVerified?: boolean } = {},
) => call('POST', '/auth/passkey/login/verify', { body: await passkeyAssertion(device, soft) });

async function auditOf(token: string, action: string) {
  const r = await call('GET', `/admin/audit?action=${action}&pageSize=50`, { token });
  return (r.body.data as { items: { result: string; actorEmail: string | null; detail: string }[] })
    .items;
}

const adminPw = { password: ADMIN.password };
const memberPw = { password: MEMBER.password };

describe('패스키 등록·로그인', () => {
  it('꺼져 있으면 등록도 로그인도 안 되고, 켜면 등록 → 이메일 없이 로그인, 이름 바꾸기·지우기, 감사 로그', async () => {
    const admin = await install();
    expect((await call('GET', '/auth/methods')).body.data).toMatchObject({
      passwordLogin: true,
      passkeyLogin: false,
    });
    expect((await call('POST', '/auth/passkey/login/options')).body).toMatchObject({
      code: 'PASSKEY_LOGIN_DISABLED',
    });
    expect((await call('POST', '/auth/passkey/register/options', { token: admin })).status).toBe(
      403,
    );

    // 켜기는 다른 보안 설정처럼 PIN
    expect(
      (await call('PUT', '/admin/security', { token: admin, body: { passkeyLogin: true } })).body,
    ).toMatchObject({ code: 'PIN_REQUIRED' });
    expect((await policy(admin, { passkeyLogin: true })).status).toBe(200);
    expect((await auditOf(admin, 'admin.security.update'))[0]!.detail).toBe('패스키 로그인 켬');

    // 본인 확인 없이는 등록 불가, 틀린 비밀번호는 403
    expect(
      (await call('POST', '/auth/passkey/register/options', { token: admin })).body,
    ).toMatchObject({ code: 'IDENTITY_REQUIRED' });
    const wrong = await call('POST', '/auth/passkey/confirm', {
      token: admin,
      body: { password: 'wrong' },
    });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toMatchObject({ code: 'CONFIRM_FAILED' });

    const { device, id } = await registerPasskey(admin, adminPw, '내 노트북');
    const mine = await call('GET', `/auth/passkey?origin=${encodeURIComponent(origin)}`, {
      token: admin,
    });
    expect(mine.body.data).toMatchObject({
      enabled: true,
      passkeys: [{ id, name: '내 노트북', rpId: 'localhost', synced: false, lastUsedAt: null }],
      confirmMethods: { password: true, totp: false, passkey: true },
    });

    const signedIn = await passkeyLogin(device);
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    expect(signedIn.body.data).toMatchObject({
      type: 'session',
      email: ADMIN.email,
      isAdmin: true,
      mfaSetupRequired: false,
    });
    const token = (signedIn.body.data as { tokens: { accessToken: string } }).tokens.accessToken;
    expect((await call('GET', '/auth/me', { token })).body.data).toMatchObject({
      email: ADMIN.email,
      passkeyCount: 1,
    });
    const users = (await call('GET', '/admin/users', { token })).body.data as {
      users: { passkeyCount: number }[];
    };
    expect(users.users[0]!.passkeyCount).toBe(1);

    expect(
      (await call('PATCH', `/auth/passkey/${id}`, { token, body: { name: '  새 이름 ' } })).status,
    ).toBe(200);
    const listed = (await call('GET', '/auth/passkey', { token })).body.data as {
      passkeys: { name: string; lastUsedAt: string | null }[];
    };
    expect(listed.passkeys[0]).toMatchObject({ name: '새 이름' });
    expect(listed.passkeys[0]!.lastUsedAt).toBeTruthy();

    // 지우기도 본인 확인 (이 세션은 아직 안 함)
    expect((await call('DELETE', `/auth/passkey/${id}`, { token })).body).toMatchObject({
      code: 'IDENTITY_REQUIRED',
    });
    expect(
      (
        await call('DELETE', `/auth/passkey/${id}`, {
          token,
          identity: await identity(token, adminPw),
        })
      ).status,
    ).toBe(200);
    expect((await passkeyLogin(device)).body).toMatchObject({ code: 'PASSKEY_UNKNOWN' });

    expect((await auditOf(token, 'auth.login.passkey')).map((i) => i.result)).toEqual([
      'failure',
      'success',
    ]);
    for (const action of ['passkey.register', 'passkey.rename', 'passkey.delete']) {
      expect(await auditOf(token, action), action).toHaveLength(1);
    }
    expect((await auditOf(token, 'passkey.confirm'))[0]).toMatchObject({
      result: 'failure',
      detail: '비밀번호 틀림',
    });
  }, 60_000);

  it('챌린지는 한 번만·5분, 복제 의심·사용자 확인 없음·다른 주소 서명은 거절', async () => {
    const admin = await install();
    await policy(admin, { passkeyLogin: true });
    const { device } = await registerPasskey(admin, adminPw);

    const used = await passkeyAssertion(device);
    expect((await call('POST', '/auth/passkey/login/verify', { body: used })).status).toBe(200);
    expect((await call('POST', '/auth/passkey/login/verify', { body: used })).body).toMatchObject({
      code: 'PASSKEY_EXPIRED',
    });

    const old = await passkeyAssertion(device);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + PASSKEY_CHALLENGE_TTL_MS + 1 });
    expect((await call('POST', '/auth/passkey/login/verify', { body: old })).body).toMatchObject({
      code: 'PASSKEY_EXPIRED',
    });
    vi.useRealTimers();

    expect((await passkeyLogin(device, { userVerified: false })).body).toMatchObject({
      code: 'PASSKEY_INVALID',
    });
    expect((await passkeyLogin(device, { origin: 'https://evil.example' })).body).toMatchObject({
      code: 'PASSKEY_INVALID',
    });
    device.counter = 0; // 서명 횟수가 뒤로 감 = 복제본
    expect((await passkeyLogin(device)).body).toMatchObject({ code: 'PASSKEY_CLONED' });
    expect((await auditOf(admin, 'auth.login.passkey'))[0]).toMatchObject({
      result: 'failure',
      actorEmail: ADMIN.email,
    });
  }, 60_000);

  it('틀린 패스키가 이어지면 잠긴다', async () => {
    const admin = await install();
    await policy(admin, { passkeyLogin: true });
    const { device } = await registerPasskey(admin, adminPw);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++)
      statuses.push((await passkeyLogin(device, { userVerified: false })).status);
    expect(statuses).toEqual([401, 401, 401, 401, 429, 429]);
  }, 60_000);

  it('꺼진 계정은 패스키로도 못 들어오고, 삭제하면 패스키도 지워지며, 남의 패스키는 보거나 지울 수 없다', async () => {
    const admin = await install();
    await policy(admin, { passkeyLogin: true });
    const userId = await createUser(admin);
    const member = await passwordLogin(MEMBER.email, MEMBER.password);
    const { device, id } = await registerPasskey(member, memberPw);
    const adminIdentity = await identity(admin, adminPw);
    expect(
      (await call('DELETE', `/auth/passkey/${id}`, { token: admin, identity: adminIdentity }))
        .status,
    ).toBe(404);
    expect(
      (await call('PATCH', `/auth/passkey/${id}`, { token: admin, body: { name: 'x' } })).status,
    ).toBe(404);
    // 증표는 만든 사람의 세션에서만
    expect(
      (
        await call('POST', '/auth/passkey/register/options', {
          token: member,
          identity: adminIdentity,
        })
      ).status,
    ).toBe(403);

    expect(
      (await call('PATCH', `/admin/users/${userId}`, { token: admin, body: { isActive: false } }))
        .status,
    ).toBe(200);
    const off = await passkeyLogin(device);
    expect(off.status).toBe(403);
    expect(off.body).toMatchObject({ code: 'ACCOUNT_DISABLED' });
    expect(
      (await call('DELETE', `/admin/users/${userId}`, { token: admin, body: { pin: ADMIN.pin } }))
        .status,
    ).toBe(200);
    expect((await h.pg.query('SELECT id FROM passkeys')).rows).toHaveLength(0);
  }, 60_000);

  it('관리자가 다른 사람 패스키 모두 지우기: PIN, 그 사람의 로그인도 끊김, 본인 것은 안 됨', async () => {
    const admin = await install();
    await policy(admin, { passkeyLogin: true });
    const userId = await createUser(admin);
    const member = await passwordLogin(MEMBER.email, MEMBER.password);
    const { device } = await registerPasskey(member, memberPw);
    const pathname = `/admin/users/${userId}/passkeys`;
    // 저장할 때 받은 PIN 증표는 헤더로 보내야 하므로 여기서는 다시 묻는다
    expect((await call('DELETE', pathname, { token: admin })).body).toMatchObject({
      code: 'PIN_REQUIRED',
    });
    const pin = await pinGrant(admin);
    expect((await call('DELETE', pathname, { token: admin, pin })).body.data).toMatchObject({
      removed: 1,
    });
    expect((await call('GET', '/auth/me', { token: member })).status).toBe(401);
    expect((await passkeyLogin(device)).body).toMatchObject({ code: 'PASSKEY_UNKNOWN' });
    const me = (await call('GET', '/auth/me', { token: admin })).body.data as {
      userId?: string;
      id?: string;
    };
    expect(
      (await call('DELETE', `/admin/users/${me.userId ?? me.id}/passkeys`, { token: admin, pin }))
        .status,
    ).toBe(400);
    expect(await auditOf(admin, 'admin.user.passkeys_reset')).toHaveLength(1);
  }, 60_000);
});

describe('잠김 방지', () => {
  it('관리자 패스키가 있어야 비밀번호 로그인을 끌 수 있고, 그 뒤에는 마지막 방법을 없애는 동작을 모두 막는다', async () => {
    const admin = await install();
    const blocked = {
      status: 400,
      body: { code: 'LAST_LOGIN_METHOD', error: LAST_LOGIN_METHOD_MESSAGE },
    };
    expect(await policy(admin, { passwordLogin: false, passkeyLogin: true })).toMatchObject(
      blocked,
    );
    await policy(admin, { passkeyLogin: true });
    // 일반 사용자의 패스키는 세지 않는다
    await createUser(admin);
    await registerPasskey(await passwordLogin(MEMBER.email, MEMBER.password), memberPw);
    expect(await policy(admin, { passwordLogin: false })).toMatchObject(blocked);

    const secondId = await createUser(admin, 'second@example.test', true);
    const second = await passwordLogin('second@example.test', MEMBER.password);
    const { device, id, grant } = await registerPasskey(second, memberPw);
    expect((await policy(admin, { passwordLogin: false })).status).toBe(200);
    const security = (await call('GET', '/admin/security', { token: admin })).body.data;
    // 관리자(admin)는 패스키가 없어 비밀번호 로그인이 꺼지면 다시 들어올 수 없는 사람으로 센다
    expect(security).toMatchObject({ usersWithoutPasskey: 1, selfPasskey: false });
    expect(
      (
        await call('POST', '/auth/login', {
          body: { email: ADMIN.email, password: ADMIN.password },
        })
      ).status,
    ).toBe(403);

    // second가 마지막 방법: 지우기·끄기·관리자 해제·삭제·패스키 초기화·패스키 로그인 끄기 모두 막힘
    const pin = await pinGrant(admin);
    expect(
      await call('DELETE', `/auth/passkey/${id}`, { token: second, identity: grant }),
    ).toMatchObject(blocked);
    expect(
      await call('PATCH', `/admin/users/${secondId}`, {
        token: admin,
        pin,
        body: { isActive: false },
      }),
    ).toMatchObject(blocked);
    expect(
      await call('PATCH', `/admin/users/${secondId}`, {
        token: admin,
        pin,
        body: { isAdmin: false },
      }),
    ).toMatchObject(blocked);
    expect(await call('DELETE', `/admin/users/${secondId}`, { token: admin, pin })).toMatchObject(
      blocked,
    );
    expect(
      await call('DELETE', `/admin/users/${secondId}/passkeys`, { token: admin, pin }),
    ).toMatchObject(blocked);
    expect(await policy(admin, { passkeyLogin: false })).toMatchObject(blocked);
    expect((await passkeyLogin(device)).status).toBe(200);

    // 다른 관리자도 등록하면 풀린다. 둘이 동시에 지워도 하나는 막힌다
    const mine = await registerPasskey(admin, adminPw);
    const both = await Promise.all([
      call('DELETE', `/auth/passkey/${id}`, { token: second, identity: grant }),
      call('DELETE', `/auth/passkey/${mine.id}`, { token: admin, identity: mine.grant }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
  }, 60_000);

  it('서버 셸 재설정: 비밀번호 로그인을 다시 켜고, 패스키는 --clear-passkeys일 때만 지운다', async () => {
    const admin = await install();
    await policy(admin, { passkeyLogin: true });
    const { device } = await registerPasskey(admin, adminPw);
    await policy(admin, { passwordLogin: false, requireMfa: true });
    const db = s.runtime.appServices!.db;

    const kept = await runLocalAdminReset(db, { clearPin: false });
    expect(kept).toMatchObject({
      passwordLoginEnabled: true,
      passkeysCleared: 0,
      passkeysLeft: 1,
      needsPasskey: true,
    });
    expect((await passkeyLogin(device)).status).toBe(200);
    const cleared = await runLocalAdminReset(db, { clearPin: false, clearPasskeys: true });
    expect(cleared).toMatchObject({
      passwordLoginEnabled: false,
      passkeysCleared: 1,
      passkeysLeft: 0,
      needsPasskey: false,
    });

    // 이 버전의 표가 아직 없는 DB에서도 된다
    await db.query('DROP TABLE passkeys');
    expect(await runLocalAdminReset(db, { clearPin: false, clearPasskeys: true })).toMatchObject({
      passkeysCleared: 0,
    });
  }, 60_000);
});

describe('2단계 인증 요구와 패스키', () => {
  it('패스키로도 요구를 켜고 채울 수 있고, 패스키뿐인 계정은 비밀번호 하나로 들어올 수 없다', async () => {
    const admin = await install();
    await createUser(admin);
    expect((await policy(admin, { requireMfa: true })).body).toMatchObject({
      code: 'MFA_SELF_REQUIRED',
    });
    await policy(admin, { passkeyLogin: true });
    expect((await policy(admin, { requireMfa: true })).body).toMatchObject({
      code: 'MFA_SELF_REQUIRED',
    });
    const { device } = await registerPasskey(admin, adminPw);
    expect((await policy(admin, { requireMfa: true })).status).toBe(200);
    expect((await call('GET', '/admin/users', { token: admin })).status).toBe(200);
    // 요구가 켜진 채로 패스키 로그인을 끄면 본인이 막히므로 거절
    expect((await policy(admin, { passkeyLogin: false })).body).toMatchObject({
      code: 'MFA_SELF_REQUIRED',
    });

    const refused = await call('POST', '/auth/login', {
      body: { email: ADMIN.email, password: ADMIN.password },
    });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'PASSKEY_REQUIRED', hosts: ['localhost'] });
    // 틀린 비밀번호에는 패스키가 있다는 것을 알리지 않는다
    expect(
      (await call('POST', '/auth/login', { body: { email: ADMIN.email, password: 'wrong' } })).body[
        'code'
      ],
    ).not.toBe('PASSKEY_REQUIRED');
    expect((await passkeyLogin(device)).body.data).toMatchObject({
      type: 'session',
      mfaSetupRequired: false,
    });

    // 아무것도 없는 사용자: 등록 화면에서 패스키를 골라 풀린다
    const member = await passwordLogin(MEMBER.email, MEMBER.password);
    expect((await call('GET', '/core/modules', { token: member })).body).toMatchObject({
      code: 'MFA_SETUP_REQUIRED',
    });
    await registerPasskey(member, memberPw);
    expect((await call('GET', '/core/modules', { token: member })).status).toBe(200);
    expect((await call('GET', '/auth/me', { token: member })).body.data).toMatchObject({
      mfaSetupRequired: false,
      totpEnabled: false,
    });
    // 패스키뿐이면 본인 확인도 비밀번호로는 안 되고 패스키로
    expect(
      (await call('POST', '/auth/passkey/confirm', { token: member, body: memberPw })).body,
    ).toMatchObject({ code: 'CONFIRM_METHOD' });
  }, 60_000);

  it('TOTP가 있으면 본인 확인은 인증 앱 코드나 패스키로 (비밀번호만으로는 안 됨)', async () => {
    const admin = await install();
    await policy(admin, { passkeyLogin: true });
    const secret = (
      (await call('POST', '/auth/totp/enroll', { token: admin, body: {} })).body.data as {
        secret: string;
      }
    ).secret;
    expect(
      (
        await call('POST', '/auth/totp/confirm', {
          token: admin,
          body: { code: authenticator.generate(secret) },
        })
      ).status,
    ).toBe(200);
    expect(
      (await call('POST', '/auth/passkey/confirm', { token: admin, body: adminPw })).body,
    ).toMatchObject({ code: 'CONFIRM_METHOD' });
    const { device } = await registerPasskey(admin, { code: authenticator.generate(secret) });

    const start = await call('POST', '/auth/passkey/confirm/options', { token: admin });
    const { challengeId, options } = start.body.data as unknown as Options;
    const response = device.get(options, { origin });
    // 본인 확인용 응답으로 로그인할 수 없고, 그 챌린지는 버려진다
    expect(
      (await call('POST', '/auth/passkey/login/verify', { body: { challengeId, response } })).body,
    ).toMatchObject({ code: 'PASSKEY_EXPIRED' });
    const again = (await call('POST', '/auth/passkey/confirm/options', { token: admin })).body
      .data as unknown as Options;
    await identity(admin, {
      challengeId: again.challengeId,
      response: device.get(again.options, { origin }),
    });
    // 패스키 로그인은 TOTP를 다시 묻지 않는다
    expect((await passkeyLogin(device)).body.data).toMatchObject({ type: 'session' });
  }, 60_000);
});

describe('패스키 주소', () => {
  const issueOf = async (from: string, headers: Record<string, string> = {}) =>
    (await call('POST', '/auth/passkey/login/options', { headers: { Origin: from, ...headers } }))
      .body['issue'];

  it('http·IP·요청 Host와 다른 주소는 이유와 함께 거절', async () => {
    await policy(await install(), { passkeyLogin: true });
    expect(await issueOf('http://fieldstack.example.test')).toBe('insecure');
    expect(await issueOf(s.url)).toBe('ip_address');
    expect(await issueOf('https://192.168.0.10')).toBe('ip_address');
    expect(await issueOf('https://evil.example')).toBe('host_mismatch');
    // 믿지 않는 프록시 머리글로는 바꿀 수 없다
    expect(await issueOf('https://evil.example', { 'X-Forwarded-Host': 'evil.example' })).toBe(
      'host_mismatch',
    );
    const methods = await call(
      'GET',
      `/auth/methods?origin=${encodeURIComponent('http://10.0.0.5:3000')}`,
    );
    expect(methods.body.data).toMatchObject({ passkeyLogin: true, passkeyIssue: 'ip_address' });
  }, 60_000);

  it('PUBLIC_URL을 정하면 그 주소와 localhost만, 다른 주소로 등록한 패스키는 잠김 방지에 세지 않는다', async () => {
    const admin = await install();
    await policy(admin, { passkeyLogin: true });
    await registerPasskey(admin, adminPw);
    await h.pg.query("UPDATE passkeys SET rp_id = 'old.example.test'");
    await s.close();
    vi.stubEnv('PUBLIC_URL', 'https://fieldstack.example.test');
    s = await h.start();
    origin = s.url.replace('127.0.0.1', 'localhost');

    const start = await call('POST', '/auth/passkey/login/options', {
      headers: { Origin: 'https://fieldstack.example.test' },
    });
    expect((start.body.data as { options: { rpId: string } }).options.rpId).toBe(
      'fieldstack.example.test',
    );
    expect(await issueOf('https://other.example.test')).toBe('other_address');
    expect(await issueOf(origin)).toBeUndefined();
    const token = await passwordLogin(ADMIN.email, ADMIN.password);
    expect(await policy(token, { passwordLogin: false })).toMatchObject({
      body: { code: 'LAST_LOGIN_METHOD' },
    });
    expect((await call('GET', '/admin/security', { token })).body.data).toMatchObject({
      passkeyPublicOrigin: 'https://fieldstack.example.test',
      selfPasskey: false,
    });
  }, 60_000);

  const HOME = 'https://home.example.test';
  const homeHeaders = { headers: { Origin: HOME } };
  /** 지금 연 주소를 바꿔 등록·로그인 (서버는 같은 127.0.0.1, 브라우저의 Origin만 다름) */
  async function registerAt(token: string, from: string) {
    const device = new SoftAuthenticator();
    const grant = await identity(token, adminPw);
    const headers = { Origin: from };
    const start = await call('POST', '/auth/passkey/register/options', { token, identity: grant, headers });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    const { challengeId, options } = start.body.data as unknown as Options;
    const response = device.create(options, { origin: from });
    const verify = () =>
      call('POST', '/auth/passkey/register/verify', {
        token,
        identity: grant,
        headers,
        body: { challengeId, response, name: '새 주소' },
      });
    return { device, rpId: options.rp.id, verify };
  }
  async function loginAt(device: SoftAuthenticator, from: string) {
    const headers = { Origin: from };
    const start = await call('POST', '/auth/passkey/login/options', { headers });
    const { challengeId, options } = start.body.data as unknown as Options;
    const response = device.get(options, { origin: from });
    return call('POST', '/auth/passkey/login/verify', { headers, body: { challengeId, response } });
  }

  it('보안 탭에 적은 RP ID·오리진이 PUBLIC_URL보다 먼저이고, 비우면 원래 규칙으로 돌아간다', async () => {
    await s.close();
    vi.stubEnv('PUBLIC_URL', 'https://fieldstack.example.test');
    s = await h.start();
    origin = s.url.replace('127.0.0.1', 'localhost');
    const admin = await install();
    const saved = await policy(admin, {
      passkeyLogin: true,
      passkeyRpId: ' Example.test ',
      passkeyOrigins: [`${HOME}/`, '', 'https://b.example.test:8443', HOME],
    });
    expect(saved.body.data).toMatchObject({
      policy: { passkeyRpId: 'example.test', passkeyOrigins: [HOME, 'https://b.example.test:8443'] },
      passkeyPublicOrigin: 'https://fieldstack.example.test',
    });

    // 적은 오리진에서 적은 RP ID로 등록하고, 허용된 다른 오리진에서 로그인
    const made = await registerAt(admin, HOME);
    expect(made.rpId).toBe('example.test');
    expect((await made.verify()).status).toBe(201);
    expect((await loginAt(made.device, 'https://b.example.test:8443')).body.data).toMatchObject({ type: 'session' });
    for (const other of ['https://fieldstack.example.test', 'https://evil.example.test', 'https://example.test'])
      expect(await issueOf(other), other).toBe('other_address');
    expect(await issueOf(origin)).toBeUndefined(); // localhost는 늘 됨
    const overview = await call('GET', '/auth/passkey', { token: admin, ...homeHeaders });
    expect(overview.body.data).toMatchObject({ site: { rpId: 'example.test' } });
    expect((await call('GET', '/admin/security', { token: admin })).body.data).toMatchObject({
      passkeyCounts: [{ rpId: 'example.test', count: 1 }],
      selfPasskey: true,
    });

    // 비우면 PUBLIC_URL
    await policy(admin, { passkeyRpId: '', passkeyOrigins: [] });
    expect(await issueOf('https://fieldstack.example.test')).toBeUndefined();
    expect(await issueOf(HOME)).toBe('other_address');

    // 감사 로그에 앞뒤 값
    const { rows } = await h.pg.query<{ detail: string }>(
      "SELECT detail FROM audit_log WHERE action = 'admin.security.update' ORDER BY created_at",
    );
    expect(rows[0]!.detail).toContain('패스키 RP ID (비움) → example.test');
    expect(rows[1]!.detail).toContain(`패스키 허용된 오리진 ${HOME} https://b.example.test:8443 → (비움)`);
  }, 60_000);

  it('틀린 주소는 칸마다 이유와 함께 거절하고(PIN 전), PIN 없이는 저장하지 않는다', async () => {
    const admin = await install();
    const put = (body: Record<string, unknown>) => call('PUT', '/admin/security', { token: admin, body });
    const bad = await put({ passkeyRpId: '192.168.0.5', passkeyOrigins: ['http://home.example.test'] });
    expect(bad).toMatchObject({
      status: 400,
      body: {
        code: 'INVALID_PASSKEY_SITE',
        issues: [
          { field: 'rpId', issue: 'ip_address' },
          { field: 'origins', issue: 'insecure', value: 'http://home.example.test' },
        ],
      },
    });
    expect((await put({ passkeyRpId: 'example.test', passkeyOrigins: ['https://other.test'] })).body).toMatchObject({
      issues: [{ field: 'origins', issue: 'outside_rp_id' }],
    });
    expect((await put({ passkeyRpId: 'example.test' })).body).toMatchObject({ code: 'PIN_REQUIRED' });
    const { rows } = await h.pg.query("SELECT value FROM system_settings WHERE key = 'auth.passkey_rp_id' AND value <> ''");
    expect(rows).toEqual([]);
  }, 60_000);

  it('비밀번호 로그인이 꺼져 있으면, 아무 관리자도 못 들어오게 되는 주소로는 바꿀 수 없다', async () => {
    const admin = await install();
    await policy(admin, { passkeyLogin: true, passkeyRpId: 'example.test', passkeyOrigins: [HOME] });
    const made = await registerAt(admin, HOME);
    expect((await made.verify()).status).toBe(201);
    expect((await policy(admin, { passwordLogin: false })).status).toBe(200);

    for (const change of [
      { passkeyRpId: 'home.example.test' },
      { passkeyRpId: '' },
      { passkeyRpId: 'other.test', passkeyOrigins: [] },
    ])
      expect((await policy(admin, change)).body, JSON.stringify(change)).toMatchObject({ code: 'PASSKEY_SITE_LOCKOUT' });
    expect((await loginAt(made.device, HOME)).status).toBe(200);
    // 오리진만 더하는 것은 된다. 비밀번호 로그인을 함께 켜면 주소도 바꿀 수 있다
    expect((await policy(admin, { passkeyOrigins: [HOME, 'https://b.example.test'] })).status).toBe(200);
    expect((await policy(admin, { passwordLogin: true, passkeyRpId: 'other.test', passkeyOrigins: [] })).status).toBe(200);
    expect((await call('GET', '/admin/security', { token: admin })).body.data).toMatchObject({ selfPasskey: false });
    expect((await policy(admin, { passwordLogin: false })).body).toMatchObject({ code: 'LAST_LOGIN_METHOD' });
  }, 60_000);

  it('주소를 바꾸면 앞서 만든 요청(챌린지)은 버린다', async () => {
    const admin = await install();
    await policy(admin, { passkeyLogin: true, passkeyRpId: 'example.test', passkeyOrigins: [HOME] });
    const pending = await registerAt(admin, HOME);
    await policy(admin, { passkeyRpId: 'home.example.test' });
    expect((await pending.verify()).body).toMatchObject({ code: 'PASSKEY_EXPIRED' });
  }, 60_000);
});

const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

describe('SQLite·실제 PostgreSQL에서도 같은 흐름 (패스키)', () => {
  it.each(['sqlite', 'postgres'] as const)(
    '%s: 마이그레이션·등록·로그인·횟수 저장·잠김 방지·삭제',
    async (kind) => {
      if (kind === 'postgres' && !TEST_POSTGRES_URL) return; // TEST_POSTGRES_URL이 있을 때만 (실제 서버)
      const core = await import('@fieldstack/core');
      let pgAdmin: InstanceType<typeof core.PostgresProvider> | null = null;
      const pgName = `fs_passkey_${Date.now().toString(36)}`;
      let pgUrl = '';
      if (kind === 'postgres') {
        pgAdmin = new core.PostgresProvider({ connectionString: TEST_POSTGRES_URL! });
        await pgAdmin.connect();
        await pgAdmin.query(`CREATE DATABASE ${pgName}`);
        const u = new URL(TEST_POSTGRES_URL!);
        u.pathname = `/${pgName}`;
        pgUrl = u.toString();
      }
      try {
        const connect = async (): Promise<DbProvider> => {
          const db: DbProvider =
            kind === 'sqlite'
              ? new core.SqliteProvider({ connectionString: getSettings().sqlitePath.value })
              : new core.PostgresProvider({ connectionString: pgUrl });
          await db.connect();
          return db;
        };
        await s.close();
        s = await h.start({
          openSetupDb: kind === 'sqlite' ? defaultRuntimeDeps().openSetupDb : connect,
          connectDb: connect,
          releaseDb: async (db: DbProvider) => db.disconnect(),
        });
        origin = s.url.replace('127.0.0.1', 'localhost');
        const admin = await install(
          kind === 'sqlite'
            ? { provider: 'sqlite', sqlitePath: 'db/fieldstack.db' }
            : { provider: 'postgres', url: pgUrl },
        );
        await policy(admin, { passkeyLogin: true });
        const { device, id, grant } = await registerPasskey(admin, adminPw, '실제 DB');
        expect((await passkeyLogin(device)).status).toBe(200);
        const db = s.runtime.appServices!.db;
        const [row] = await db.query<{ counter: string | number; last_used_at: unknown }>(
          'SELECT counter, last_used_at FROM passkeys',
        );
        expect(Number(row!.counter)).toBe(device.counter);
        expect(row!.last_used_at).toBeTruthy();
        const { passkeys } = (await call('GET', '/auth/passkey', { token: admin })).body.data as {
          passkeys: { createdAt: string; lastUsedAt: string }[];
        };
        // 화면이 읽을 수 있는 날짜인지 (두 DB 모두)
        expect(Math.abs(new Date(passkeys[0]!.createdAt).getTime() - Date.now())).toBeLessThan(
          60_000,
        );
        expect(Math.abs(new Date(passkeys[0]!.lastUsedAt).getTime() - Date.now())).toBeLessThan(
          60_000,
        );

        expect((await policy(admin, { passwordLogin: false })).status).toBe(200);
        expect(
          (await call('DELETE', `/auth/passkey/${id}`, { token: admin, identity: grant })).body,
        ).toMatchObject({ code: 'LAST_LOGIN_METHOD' });
        expect((await policy(admin, { passwordLogin: true })).status).toBe(200);
        expect(
          (await call('DELETE', `/auth/passkey/${id}`, { token: admin, identity: grant })).status,
        ).toBe(200);

        // 사용자를 지우면 패스키도 함께 (외래 키)
        const userId = await createUser(admin);
        await registerPasskey(await passwordLogin(MEMBER.email, MEMBER.password), memberPw);
        expect(
          (
            await call('DELETE', `/admin/users/${userId}`, {
              token: admin,
              body: { pin: ADMIN.pin },
            })
          ).status,
        ).toBe(200);
        expect(await db.query('SELECT id FROM passkeys')).toHaveLength(0);
        if (kind === 'postgres') {
          const [v] = await db.query<{ v: string }>(
            "SELECT current_setting('server_version') AS v",
          );
          console.log(`[passkeys] 실제 PostgreSQL ${v?.v ?? '?'} 에서 통과`);
        }
      } finally {
        if (pgAdmin) {
          await s.close();
          await pgAdmin.query(`DROP DATABASE IF EXISTS ${pgName} WITH (FORCE)`);
          await pgAdmin.disconnect();
        }
      }
    },
    60_000,
  );
});
