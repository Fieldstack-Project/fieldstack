import dns from 'node:dns';

import { authenticator } from 'otplib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { runLocalAdminReset } from '../cli/mode1-local-reset';
import { getSettings } from '../config/settings';
import { defaultRuntimeDeps } from '../runtime';
import { LAST_LOGIN_METHOD_MESSAGE, OIDC_PRIVATE_HTTP_LOCKOUT_MESSAGE } from '../security/auth-policy';
import { assertAllowed } from '../security/oidc-fetch';
import { OIDC_FLOW_TTL_MS, OIDC_RESULT_TTL_MS } from '../security/oidc-flow';
import { FakeOidc, type NextLogin } from '../test-support/fake-oidc';
import { startTestProvider } from '../test-support/oidc-provider';
import {
  ADMIN,
  createHarness,
  DB_INPUT,
  postComplete,
  type Harness,
  type Server,
} from '../test-support/runtime-harness';

// 5부 F5 ③ 싱글 사인온(OIDC): 진짜 공급자(oidc-provider)로 끝까지, 틀린 응답 거절, 가입·연결 규칙, 2단계 인증, 잠김 방지, 시크릿.

const MEMBER = { email: 'member@example.test', password: 'Member-Pass-2026!' };
const ALICE: NextLogin = {
  sub: 'alice-1',
  email: 'alice@example.test',
  email_verified: true,
  name: 'Alice',
};

let h: Harness;
let s: Server;
let idp: FakeOidc;

beforeEach(async () => {
  h = await createHarness();
  s = await h.start();
  idp = await new FakeOidc().start();
});

afterEach(async () => {
  vi.useRealTimers();
  await idp.close();
  await h.cleanup();
});

interface Reply {
  status: number;
  body: Record<string, unknown> & { data?: Record<string, unknown> };
}
interface CallOptions {
  token?: string | undefined;
  body?: unknown;
  identity?: string;
  origin?: string;
  browser?: Browser;
}

/** 쿠키를 기억하는 브라우저 흉내 (주소별로 나누지 않음 — 쿠키 이름이 겹치지 않는다) */
class Browser {
  private readonly jar = new Map<string, string>();
  public get cookie(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  public async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: { ...(init.headers as Record<string, string>), Cookie: this.cookie },
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const at = pair!.indexOf('=');
      const gone = attrs.some((a) => /expires=Thu, 01 Jan 1970/i.test(a));
      if (gone) this.jar.delete(pair!.slice(0, at));
      else this.jar.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return res;
  }
}

async function call(method: string, pathname: string, o: CallOptions = {}): Promise<Reply> {
  const res = await (o.browser ?? new Browser()).fetch(`${s.url}${pathname}`, {
    method,
    headers: {
      Origin: o.origin ?? s.url,
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      ...(o.identity ? { 'X-Identity-Token': o.identity } : {}),
      ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Reply['body'] };
}

const tokenOf = (r: Reply) =>
  (r.body.data as { tokens: { accessToken: string } }).tokens.accessToken;

async function passwordLogin(email: string, password: string): Promise<string> {
  const r = await call('POST', '/auth/login', { body: { email, password } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return tokenOf(r);
}

async function install(db: unknown = DB_INPUT): Promise<string> {
  const r = await postComplete(s.url, { admin: ADMIN, db });
  expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
  return passwordLogin(ADMIN.email, ADMIN.password);
}

/** 보안 탭 저장 (PIN 포함) */
const policy = (token: string, body: Record<string, unknown>) =>
  call('PUT', '/admin/security', { token, body: { ...body, pin: ADMIN.pin } });

const providerForm = (issuer = idp.issuer) => ({
  oidcLogin: true,
  oidcDisplayName: '우리집 계정',
  oidcIssuer: issuer,
  oidcClientId: idp.clientId,
  oidcClientSecret: idp.clientSecret,
});

async function installWithSso(extra: Record<string, unknown> = {}): Promise<string> {
  const admin = await install();
  const saved = await policy(admin, { ...providerForm(), ...extra });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return admin;
}

interface FlowOptions {
  path?: string;
  body?: Record<string, unknown>;
  token?: string;
  identity?: string;
  browser?: Browser;
}

/** 단추를 누른 뒤 공급자에서 돌아올 주소까지 */
async function toCallback(login: NextLogin, o: FlowOptions = {}) {
  idp.next = login;
  const browser = o.browser ?? new Browser();
  const start = await call('POST', o.path ?? '/auth/oidc/start', { ...o, body: o.body ?? {}, browser });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  const away = await fetch((start.body.data as { url: string }).url, { redirect: 'manual' });
  return { browser, callback: away.headers.get('location')! };
}

/** 돌아온 주소를 열고, 화면이 받을 번호를 돌려준다 */
async function returnTo(browser: Browser, callback: string): Promise<string> {
  const res = await browser.fetch(callback);
  expect(res.status).toBe(303);
  expect(res.headers.get('cache-control')).toBe('no-store');
  const location = res.headers.get('location')!;
  expect(location).toMatch(/^\/#sso\/([0-9a-f]{64}|expired)$/);
  return location.slice('/#sso/'.length);
}

const finish = (browser: Browser, id: string, token?: string) =>
  call('POST', '/auth/oidc/finish', { browser, body: { id }, token });

/** 처음부터 끝까지 */
async function sso(login: NextLogin, o: FlowOptions = {}): Promise<Reply> {
  const { browser, callback } = await toCallback(login, o);
  return finish(browser, await returnTo(browser, callback), o.token);
}

async function createUser(adminToken: string, email = MEMBER.email, isAdmin = false): Promise<string> {
  const r = await call('POST', '/admin/users', {
    token: adminToken,
    body: { email, isAdmin, pin: ADMIN.pin },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const { userId, passwordToken } = r.body.data as { userId: string; passwordToken: string };
  const set = await call('POST', '/auth/password/recovery/confirm', {
    body: { token: passwordToken, newPassword: MEMBER.password },
  });
  expect(set.status).toBe(200);
  return userId;
}

async function identity(token: string, body: unknown): Promise<string> {
  const r = await call('POST', '/auth/passkey/confirm', { token, body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.data as { token: string }).token;
}

/** 로그인한 사용자가 개인 설정에서 연결 */
async function linkMine(token: string, password: string, login: NextLogin): Promise<Reply> {
  const grant = await identity(token, { password });
  return sso(login, { path: '/auth/oidc/link/start', token, identity: grant });
}

async function enrollTotp(token: string): Promise<string> {
  const { secret } = (await call('POST', '/auth/totp/enroll', { token, body: {} })).body.data as {
    secret: string;
  };
  const r = await call('POST', '/auth/totp/confirm', {
    token,
    body: { code: authenticator.generate(secret) },
  });
  expect(r.status).toBe(200);
  return secret;
}

async function auditOf(token: string, action: string) {
  const r = await call('GET', `/admin/audit?action=${action}&pageSize=50`, { token });
  return (r.body.data as { items: { result: string; actorEmail: string | null; detail: string }[] })
    .items;
}

const users = async (admin: string) =>
  (
    (await call('GET', '/admin/users', { token: admin })).body.data as unknown as {
      users: {
        id: string;
        email: string;
        isAdmin: boolean;
        emailVerified: boolean;
        oidcLinked: boolean;
      }[];
    }
  ).users;

const loginOptions = async () =>
  (await call('GET', `/auth/methods?origin=${encodeURIComponent(s.url)}`)).body.data;

const setVerified = (email: string, value: boolean) =>
  s.runtime.appServices!.db.query('UPDATE users SET email_verified = $1 WHERE email = $2', [value, email]);

const adminClaims: NextLogin = { sub: 'admin-1', email: ADMIN.email, email_verified: true };

describe('진짜 공급자(oidc-provider)로 끝까지', () => {
  it('켜기 → 공급자에서 계정 고르기 → 가입 → 다시 로그인, 취소하면 알림', async () => {
    const admin = await install();
    const real = await startTestProvider({
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      redirectUris: [`${s.url}/auth/oidc/callback`],
      accounts: [{ sub: 'u1', email: 'Real@Example.test', email_verified: true, name: '진짜' }],
    });
    try {
      const saved = await policy(admin, { ...providerForm(real.issuer), registration: true });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);

      const viaProvider = async (account: string) => {
        const browser = new Browser();
        const start = await call('POST', '/auth/oidc/start', { browser, body: { remember: true } });
        let url = (start.body.data as { url: string }).url;
        let res = await browser.fetch(url);
        // 계정 고르는 화면이 나올 때까지, 고른 뒤에는 앱으로 돌아올 때까지 따라간다
        for (let i = 0; i < 10 && !url.startsWith(s.url); i++) {
          if (res.status === 200) {
            expect(await res.text()).toContain('Real@Example.test');
            res = await browser.fetch(url, { method: 'POST', body: new URLSearchParams({ account }) });
          }
          url = new URL(res.headers.get('location')!, url).href;
          if (!url.startsWith(s.url)) res = await browser.fetch(url);
        }
        return finish(browser, await returnTo(browser, url));
      };

      const first = await viaProvider('u1');
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(first.body.data).toMatchObject({
        type: 'session',
        email: 'real@example.test',
        isAdmin: false,
        isTempPassword: false,
        mfaSetupRequired: false,
        remember: true,
      });
      expect((await call('GET', '/auth/me', { token: tokenOf(first) })).status).toBe(200);
      expect((await viaProvider('u1')).status).toBe(200);
      expect((await viaProvider('')).body).toMatchObject({ code: 'OIDC_CANCELLED' });
      expect((await users(admin)).filter((u) => u.email === 'real@example.test')).toMatchObject([
        { isAdmin: false, emailVerified: true, oidcLinked: true },
      ]);
    } finally {
      await real.close();
    }
  }, 60_000);
});

describe('공급자 설정 (보안 탭)', () => {
  it('PIN 필요, 칸마다 이유, 시크릿은 암호문으로만 저장하고 돌려주지 않음, 비우면 지워짐', async () => {
    const admin = await install();
    expect(await loginOptions()).toMatchObject({ oidc: null });
    expect((await call('POST', '/auth/oidc/start', { body: {} })).body).toMatchObject({
      code: 'OIDC_LOGIN_DISABLED',
    });
    expect(
      (await call('PUT', '/admin/security', { token: admin, body: providerForm() })).body,
    ).toMatchObject({ code: 'PIN_REQUIRED' });

    const empty = await policy(admin, { oidcLogin: true });
    expect(empty.body).toMatchObject({ code: 'INVALID_OIDC' });
    expect((empty.body['issues'] as { field: string }[]).map((i) => i.field)).toEqual([
      'displayName',
      'issuer',
      'clientId',
      'clientSecret',
    ]);
    expect(
      (await policy(admin, { ...providerForm(), oidcIssuer: 'http://sso.example.test' })).body,
    ).toMatchObject({ issues: [{ field: 'issuer', issue: 'insecure' }] });

    // 공급자에 실제로 물어본다
    idp.announcedIssuer = 'https://other.example.test';
    expect((await policy(admin, providerForm())).body).toMatchObject({
      code: 'OIDC_DISCOVERY_FAILED',
      reason: 'issuer_mismatch',
      found: 'https://other.example.test',
    });
    idp.announcedIssuer = null;
    expect(
      (await policy(admin, { ...providerForm(), oidcDiscoveryUrl: `${idp.issuer}/x/.well-known/none` }))
        .body,
    ).toMatchObject({ code: 'OIDC_DISCOVERY_FAILED', reason: 'not_found' });
    expect(await loginOptions()).toMatchObject({ oidc: null });

    // 끝의 /는 공급자가 쓰는 대로 맞춘다
    const saved = await policy(admin, providerForm(`${idp.issuer}/`));
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data).toMatchObject({
      policy: { oidcIssuer: idp.issuer, oidcTrustMfa: false },
      oidc: { secret: 'ok', proven: false, linkedUsers: 0, selfLinked: false },
    });
    expect(await loginOptions()).toMatchObject({ oidc: { displayName: '우리집 계정', issue: null } });

    // 시크릿: DB에는 암호문, 응답·감사 로그에는 없음
    const seen = [
      saved.body,
      (await call('GET', '/admin/security', { token: admin })).body,
      await auditOf(admin, 'admin.security.update'),
      await s.runtime.appServices!.db.query('SELECT * FROM system_settings'),
    ];
    expect(JSON.stringify(seen)).not.toContain(idp.clientSecret);
    expect((await auditOf(admin, 'admin.security.update'))[0]!.detail).toContain('클라이언트 시크릿 바꿈');

    // 시크릿 칸을 비워 두면 그대로, 다른 설정을 저장해도 그대로
    expect((await policy(admin, { oidcDisplayName: '새 이름', oidcClientSecret: '' })).status).toBe(200);
    expect((await sso({ ...ALICE })).body).toMatchObject({ code: 'OIDC_NOT_REGISTERED' });

    const cleared = await policy(admin, {
      oidcLogin: false,
      oidcDisplayName: '',
      oidcIssuer: '',
      oidcClientId: '',
    });
    expect(cleared.body.data).toMatchObject({ oidc: { secret: 'none' }, policy: { oidcIssuer: '' } });
  });

  it('돌아올 주소: 허용된 오리진 밖에서는 시작하지 않는다', async () => {
    const admin = await installWithSso();
    const outside = 'https://evil.example.test';
    await policy(admin, { passkeyOrigins: ['https://home.example.test'] });
    expect((await call('POST', '/auth/oidc/start', { body: {}, origin: outside })).body).toMatchObject({
      code: 'OIDC_ADDRESS',
    });
    const ok = await call('POST', '/auth/oidc/start', { body: {}, origin: 'https://home.example.test' });
    expect(new URL((ok.body.data as { url: string }).url).searchParams.get('redirect_uri')).toBe(
      'https://home.example.test/auth/oidc/callback',
    );
  });
});

describe('틀린 응답은 받지 않는다', () => {
  it('PKCE·state·nonce를 쓰고, state가 틀리거나 다른 브라우저거나 두 번째면 거절', async () => {
    await installWithSso({ registration: true });
    const { browser, callback } = await toCallback(ALICE);
    expect(Object.fromEntries(idp.lastAuthorize)).toMatchObject({
      response_type: 'code',
      code_challenge_method: 'S256',
      scope: 'openid email profile',
    });
    expect(idp.lastAuthorize.get('state')).not.toBe(idp.lastAuthorize.get('nonce'));

    const wrongState = new URL(callback);
    wrongState.searchParams.set('state', 'wrong');
    expect(await returnTo(browser, wrongState.href)).toBe('expired');
    expect(await returnTo(new Browser(), callback)).toBe('expired');

    const id = await returnTo(browser, callback);
    expect((await finish(new Browser(), id)).body).toMatchObject({ code: 'OIDC_EXPIRED' });
    expect(await returnTo(browser, callback)).toBe('expired');
    expect((await finish(browser, id)).status).toBe(200);
    expect((await finish(browser, id)).body).toMatchObject({ code: 'OIDC_EXPIRED' });
  });

  it('nonce·서명·iss·aud·만료가 틀린 id_token', async () => {
    const admin = await installWithSso({ registration: true });
    const past = Math.floor(Date.now() / 1000) - 3600;
    const bad: NextLogin[] = [
      { ...ALICE, idToken: { nonce: 'wrong' } },
      { ...ALICE, idToken: { nonce: undefined } },
      { ...ALICE, badSignature: true },
      { ...ALICE, unsigned: true },
      { ...ALICE, idToken: { iss: 'https://other.example.test' } },
      { ...ALICE, idToken: { aud: 'other-client' } },
      { ...ALICE, idToken: { exp: past, iat: past - 60 } },
    ];
    for (const login of bad)
      expect(await sso(login), JSON.stringify(login)).toMatchObject({
        status: 401,
        body: { code: 'OIDC_FAILED' },
      });
    expect(await users(admin)).toHaveLength(1);
    // 틀린 응답으로는 "되는 설정"으로 세지 않는다
    expect((await call('GET', '/admin/security', { token: admin })).body.data).toMatchObject({
      oidc: { proven: false },
    });
    expect((await sso(ALICE)).status).toBe(200);
  }, 60_000);

  it('10분이 지나면 끝, 공급자가 죽어 있으면 502', async () => {
    await installWithSso({ registration: true });
    const { browser, callback } = await toCallback(ALICE);
    const id = await returnTo(browser, callback);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + OIDC_FLOW_TTL_MS + 1000 });
    expect((await finish(browser, id)).body).toMatchObject({ code: 'OIDC_EXPIRED' });
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    await idp.close();
    expect(await call('POST', '/auth/oidc/start', { body: {} })).toMatchObject({
      status: 502,
      body: { code: 'OIDC_UNREACHABLE' },
    });
  });
});

describe('처음 온 사람', () => {
  it('가입이 꺼져 있으면 막고, 켜면 일반 사용자로. 이메일이 없으면 막음', async () => {
    const admin = await installWithSso();
    expect(await sso(ALICE)).toMatchObject({ status: 403, body: { code: 'OIDC_NOT_REGISTERED' } });
    expect(await users(admin)).toHaveLength(1);
    expect((await auditOf(admin, 'auth.login.oidc'))[0]).toMatchObject({
      result: 'failure',
      actorEmail: ALICE.email,
    });

    await policy(admin, { registration: true });
    expect((await sso({ sub: 'x' })).body).toMatchObject({ code: 'OIDC_EMAIL_REQUIRED' });
    // 확인 안 된 이메일로도 가입은 되지만, 계정의 이메일은 "확인 안 됨"으로 남는다
    expect((await sso({ ...ALICE, email_verified: false, userinfoOnly: true })).status).toBe(200);
    expect((await users(admin)).find((u) => u.email === ALICE.email)).toMatchObject({
      isAdmin: false,
      emailVerified: false,
      oidcLinked: true,
    });
    // 공급자에서 이메일을 바꿔도 같은 사람 (sub로 찾음)
    expect((await sso({ ...ALICE, email: 'new@example.test' })).body.data).toMatchObject({
      email: ALICE.email,
    });
  });

  it('초대 링크: 가입이 꺼져 있어도 되고, 한 번만, 이메일을 정한 링크는 그 이메일만', async () => {
    const admin = await installWithSso();
    const make = async (body: Record<string, unknown>) =>
      (
        (
          await call('POST', '/admin/invite-links', {
            token: admin,
            body: { expiresInDays: 7, maxUses: 1, ...body },
          })
        ).body.data as { token: string }
      ).token;
    const open = await make({ note: '가족' });
    expect((await call('POST', '/auth/invite/check', { body: { token: open } })).body.data).toMatchObject({
      oidc: { displayName: '우리집 계정', issue: null },
    });
    expect((await sso(ALICE, { body: { inviteToken: open } })).status).toBe(200);
    expect((await auditOf(admin, 'auth.register'))[0]!.detail).toBe(
      '초대 링크 "가족" — 싱글 사인온으로 가입, 이메일 확인됨',
    );
    expect(
      (await call('POST', '/auth/oidc/start', { body: { inviteToken: open } })).body,
    ).toMatchObject({ code: 'INVITE_USED_UP' });
    expect(
      (await call('POST', '/auth/oidc/start', { body: { inviteToken: 'nope' } })).status,
    ).toBeGreaterThanOrEqual(400);

    const fixed = await make({ email: 'bob@example.test' });
    const mallory = { sub: 'm', email: 'mallory@example.test', email_verified: true };
    expect((await sso(mallory, { body: { inviteToken: fixed } })).body).toMatchObject({
      code: 'INVITE_EMAIL_MISMATCH',
    });
    // 이미 계정이 있는 사람이 링크로 와도 링크는 닳지 않는다
    expect((await sso(ALICE, { body: { inviteToken: fixed } })).status).toBe(200);
    const bob = { sub: 'b', email: 'Bob@Example.test', email_verified: false };
    expect((await sso(bob, { body: { inviteToken: fixed } })).status).toBe(200);
    expect(await users(admin)).toHaveLength(3);
  });

  it('같은 이메일의 계정: 양쪽 다 확인된 이메일일 때만 저절로 연결', async () => {
    const admin = await installWithSso({ registration: true });
    await createUser(admin);
    const me: NextLogin = { sub: 'm-1', email: MEMBER.email, email_verified: true };
    const refused = { status: 409, body: { code: 'OIDC_ACCOUNT_EXISTS' } };

    await setVerified(MEMBER.email, false);
    expect(await sso(me)).toMatchObject(refused);
    await setVerified(MEMBER.email, true);
    expect(await sso({ ...me, email_verified: false })).toMatchObject(refused);
    expect(await sso({ ...me, email_verified: 'yes' })).toMatchObject(refused);
    expect((await users(admin)).some((u) => u.oidcLinked)).toBe(false);

    expect((await sso(me)).body.data).toMatchObject({ type: 'session', email: MEMBER.email });
    expect((await auditOf(admin, 'oidc.link'))[0]!.detail).toContain('저절로 연결');
    // 이미 다른 공급자 계정과 연결된 계정은 같은 이메일로 온 다른 사람에게 붙지 않는다
    expect(await sso({ ...me, sub: 'm-2' })).toMatchObject(refused);
    expect(await users(admin)).toHaveLength(2);
  });

  it('꺼진 계정은 막는다', async () => {
    const admin = await installWithSso({ registration: true });
    await sso(ALICE);
    const id = (await users(admin)).find((u) => u.email === ALICE.email)!.id;
    await call('PATCH', `/admin/users/${id}`, { token: admin, body: { isActive: false, pin: ADMIN.pin } });
    expect(await sso(ALICE)).toMatchObject({ status: 403, body: { code: 'ACCOUNT_DISABLED' } });
  });
});

describe('내 계정에서 연결·해제', () => {
  it('본인 확인 뒤 연결·해제, 남의 연결·다른 세션은 안 됨, 유일한 방법이면 해제 불가', async () => {
    const admin = await installWithSso({ registration: true });
    expect(
      (await call('POST', '/auth/oidc/link/start', { token: admin, body: {} })).body,
    ).toMatchObject({ code: 'IDENTITY_REQUIRED' });
    expect(
      (await linkMine(admin, ADMIN.password, { sub: 'a1', email: 'work@corp.test' })).body.data,
    ).toMatchObject({ type: 'linked' });
    expect((await call('GET', '/auth/oidc', { token: admin })).body.data).toMatchObject({
      enabled: true,
      displayName: '우리집 계정',
      linked: { email: 'work@corp.test' },
      confirmMethods: { password: true },
    });
    expect((await sso({ sub: 'a1' })).body.data).toMatchObject({ email: ADMIN.email, isAdmin: true });

    // 다른 사용자가 같은 공급자 계정을 붙일 수 없고, 다른 세션으로 마칠 수도 없다
    await createUser(admin);
    const member = await passwordLogin(MEMBER.email, MEMBER.password);
    expect((await linkMine(member, MEMBER.password, { sub: 'a1' })).body).toMatchObject({
      code: 'OIDC_LINK_TAKEN',
    });
    const grant = await identity(member, { password: MEMBER.password });
    const { browser, callback } = await toCallback(
      { sub: 'm1' },
      { path: '/auth/oidc/link/start', token: member, identity: grant },
    );
    const id = await returnTo(browser, callback);
    expect((await finish(browser, id, admin)).body).toMatchObject({ code: 'OIDC_EXPIRED' });

    // 해제
    expect((await call('DELETE', '/auth/oidc', { token: admin })).body).toMatchObject({
      code: 'IDENTITY_REQUIRED',
    });
    const mine = await identity(admin, { password: ADMIN.password });
    expect((await call('DELETE', '/auth/oidc', { token: admin, identity: mine })).status).toBe(200);
    expect((await auditOf(admin, 'oidc.unlink'))[0]!.detail).toContain('본인이 해제');

    // 싱글 사인온으로 가입한 사람은 비밀번호가 없다
    const alice = tokenOf(await sso(ALICE));
    expect((await call('DELETE', '/auth/oidc', { token: alice })).body).toMatchObject({
      code: 'LAST_OWN_LOGIN_METHOD',
    });
  }, 60_000);

  it('비밀번호가 없는 사람은 싱글 사인온으로 본인 확인 (다른 공급자 계정은 안 됨)', async () => {
    await installWithSso({ registration: true });
    const alice = tokenOf(await sso(ALICE));
    expect((await call('GET', '/auth/oidc', { token: alice })).body.data).toMatchObject({
      confirmMethods: { password: false, oidc: true },
    });
    const confirm = { path: '/auth/oidc/confirm/start', token: alice };
    expect((await sso({ sub: 'someone-else' }, confirm)).body).toMatchObject({
      code: 'OIDC_CONFIRM_MISMATCH',
    });
    // 공급자가 예전에 한 로그인으로 답하면 받지 않는다
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect((await sso({ ...ALICE, idToken: { auth_time: old } }, confirm)).body).toMatchObject({
      code: 'OIDC_FAILED',
    });
    const ok = await sso(ALICE, confirm);
    expect(idp.lastAuthorize.get('prompt')).toBe('login');
    expect(ok.body.data).toMatchObject({ type: 'confirmed', token: expect.any(String) as string });
  });
});

// 공급자에 갔다 오면 브라우저가 예전 sessionStorage를 돌려주는 일이 있다. 토큰이 없거나 예전 것이어도 시작한 로그인을 이어 준다.
describe('연결·본인 확인에서 돌아왔을 때 로그인 잇기', () => {
  interface Tokens {
    accessToken: string;
    refreshToken: string;
  }
  type Login = { tokens: Tokens; email: string; isAdmin: boolean; remember: boolean };
  const loginOf = (r: Reply) => (r.body.data as { login: Login }).login;
  const sessionOf = (token: string) =>
    (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { sessionId: string }).sessionId;
  const signIn = async (email: string, password: string, remember = false) =>
    ((await call('POST', '/auth/login', { body: { email, password, remember } })).body.data as { tokens: Tokens })
      .tokens;
  const refresh = (refreshToken: string) => call('POST', '/auth/refresh', { body: { refreshToken } });
  const sessions = async () => (await h.pg.query<{ id: string }>('SELECT id FROM sessions')).rows.length;

  /** 개인 설정에서 연결을 눌러 공급자에 갔다가 돌아온 직후 */
  async function linkReturn(token: string, password: string, sub: string) {
    const grant = await identity(token, { password });
    const { browser, callback } = await toCallback({ sub }, { path: '/auth/oidc/link/start', token, identity: grant });
    return { browser, id: await returnTo(browser, callback) };
  }

  it('토큰이 없거나 예전 것이어도 같은 세션의 새 토큰을 주고, 두 번은 안 된다', async () => {
    const admin = await installWithSso();
    await createUser(admin);
    const loggedOut = await signIn(MEMBER.email, MEMBER.password);
    await call('POST', '/auth/logout', { token: loggedOut.accessToken });

    let current = await signIn(MEMBER.email, MEMBER.password, true);
    const session = sessionOf(current.accessToken);
    const count = await sessions();
    for (const stale of [undefined, 'not-a-token', loggedOut.accessToken, 'current']) {
      const { browser, id } = await linkReturn(current.accessToken, MEMBER.password, 'm1');
      const done = await finish(browser, id, stale === 'current' ? current.accessToken : stale);
      expect(done.body.data, String(stale)).toMatchObject({
        type: 'linked',
        login: { email: MEMBER.email, isAdmin: false, isTempPassword: false, mfaSetupRequired: false, remember: true },
      });
      const next = loginOf(done).tokens;
      expect(sessionOf(next.accessToken)).toBe(session);
      expect((await call('GET', '/auth/me', { token: next.accessToken })).status).toBe(200);
      expect((await refresh(current.refreshToken)).status).toBe(401); // 예전 리프레시 토큰은 끝
      const renewed = await refresh(next.refreshToken);
      expect(renewed.status).toBe(200);
      current = renewed.body.data as unknown as Tokens;
      expect(await sessions()).toBe(count); // 세션을 새로 만들지 않는다

      const again = await finish(browser, id, current.accessToken);
      expect(again).toMatchObject({ status: 400, body: { code: 'OIDC_EXPIRED' } });
      expect(again.body.data).toBeUndefined();
      const mine = await identity(current.accessToken, { password: MEMBER.password });
      expect((await call('DELETE', '/auth/oidc', { token: current.accessToken, identity: mine })).status).toBe(200);
    }

    // 본인 확인도 같다. 받은 증표는 이어진 세션에서 통한다
    await linkMine(admin, ADMIN.password, { sub: 'a1' });
    const { browser, callback } = await toCallback({ sub: 'a1' }, { path: '/auth/oidc/confirm/start', token: admin });
    const confirmed = await finish(browser, await returnTo(browser, callback));
    expect(confirmed.body.data).toMatchObject({ type: 'confirmed', login: { email: ADMIN.email, isAdmin: true, remember: false } });
    const token = loginOf(confirmed).tokens.accessToken;
    const grant = (confirmed.body.data as { token: string }).token;
    expect((await call('DELETE', '/auth/oidc', { token, identity: grant })).status).toBe(200);
  }, 60_000);

  it('다른 브라우저·늦은 요청·다른 로그인·끝난 로그인에는 주지 않는다', async () => {
    const admin = await installWithSso();
    const memberId = await createUser(admin);
    const linked = async () =>
      (await h.pg.query<{ id: string }>('SELECT id FROM oidc_identities')).rows.length;
    const refused = async (r: Promise<Reply>) => {
      const reply = await r;
      expect(reply).toMatchObject({ status: 400, body: { code: 'OIDC_EXPIRED' } });
      expect(reply.body.data).toBeUndefined();
      expect(await linked()).toBe(0);
    };
    let token = await passwordLogin(MEMBER.email, MEMBER.password);
    const start = () => linkReturn(token, MEMBER.password, 'm1');

    // 번호를 알아도 쿠키가 없으면 안 된다 (맞는 토큰을 보내도)
    let flow = await start();
    await refused(finish(new Browser(), flow.id));
    await refused(finish(new Browser(), flow.id, token));
    // 다른 브라우저가 시작한 다른 흐름의 쿠키로도 안 된다
    const other = await start();
    await refused(finish(other.browser, flow.id));

    // 돌아온 뒤 2분
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: now + OIDC_RESULT_TTL_MS + 1000 });
    await refused(finish(flow.browser, flow.id));
    vi.useRealTimers();

    // 이 브라우저가 지금은 다른 로그인이면 (다른 사람·같은 사람의 다른 세션)
    flow = await start();
    await refused(finish(flow.browser, flow.id, admin));
    flow = await start();
    await refused(finish(flow.browser, flow.id, await passwordLogin(MEMBER.email, MEMBER.password)));

    // 그사이 로그아웃했거나 관리자가 계정을 껐으면 되살리지 않는다
    flow = await start();
    await call('POST', '/auth/logout', { token });
    await refused(finish(flow.browser, flow.id));
    token = await passwordLogin(MEMBER.email, MEMBER.password);
    flow = await start();
    await h.pg.query('UPDATE users SET is_active = FALSE WHERE id = $1', [memberId]);
    await refused(finish(flow.browser, flow.id));
    await h.pg.query('UPDATE users SET is_active = TRUE WHERE id = $1', [memberId]);

    // 세션 기간이 지났으면
    token = await passwordLogin(MEMBER.email, MEMBER.password);
    flow = await start();
    await h.pg.query("UPDATE sessions SET expires_at = '2020-01-01T00:00:00Z' WHERE user_id = $1", [memberId]);
    await refused(finish(flow.browser, flow.id));
  }, 60_000);

  it('연결·본인 확인에 성공했을 때만: 취소·실패·로그인 흐름에는 주지 않는다', async () => {
    const admin = await installWithSso();
    const noTokens = (r: Reply, code: string) => {
      expect(r.body).toMatchObject({ success: false, code });
      expect(JSON.stringify(r.body)).not.toMatch(/token/i);
    };
    // 공급자에서 취소
    const grant = await identity(admin, { password: ADMIN.password });
    const cancelled = await toCallback({ sub: 'a1' }, { path: '/auth/oidc/link/start', token: admin, identity: grant });
    const back = new URL(cancelled.callback);
    back.searchParams.delete('code');
    back.searchParams.set('error', 'access_denied');
    noTokens(await finish(cancelled.browser, await returnTo(cancelled.browser, back.href)), 'OIDC_CANCELLED');

    // 본인 확인에서 다른 공급자 계정
    await linkMine(admin, ADMIN.password, { sub: 'a1' });
    const wrong = await toCallback({ sub: 'someone' }, { path: '/auth/oidc/confirm/start', token: admin });
    noTokens(await finish(wrong.browser, await returnTo(wrong.browser, wrong.callback)), 'OIDC_CONFIRM_MISMATCH');

    // 맞는 계정이면 된다
    const again = await toCallback({ sub: 'a1' }, { path: '/auth/oidc/confirm/start', token: admin });
    expect((await finish(again.browser, await returnTo(again.browser, again.callback))).status).toBe(200);

    // 로그인 흐름은 로그인한 채 시작하고 마쳐도 그 로그인을 이어 주지 않는다
    const login = await toCallback({ sub: 'stranger', email: 'stranger@example.test' }, { token: admin });
    noTokens(await finish(login.browser, await returnTo(login.browser, login.callback), admin), 'OIDC_NOT_REGISTERED');
  }, 60_000);
});

describe('2단계 인증', () => {
  it('기본은 첫 단계로만: TOTP를 이어서 묻고, 저절로 연결은 코드를 맞힌 뒤에', async () => {
    const admin = await installWithSso();
    const secret = await enrollTotp(admin);
    await setVerified(ADMIN.email, true);
    const first = await sso(adminClaims);
    expect(first.body.data).toMatchObject({ type: 'totp_required', email: ADMIN.email });
    expect((await users(admin))[0]!.oidcLinked).toBe(false);
    const { challengeId } = first.body.data as { challengeId: string };
    const verify = (code: string) => call('POST', '/auth/totp/verify', { body: { challengeId, code } });
    expect((await verify('000000')).status).toBe(401);
    expect((await users(admin))[0]!.oidcLinked).toBe(false);
    expect((await verify(authenticator.generate(secret))).status).toBe(200);
    expect((await users(admin))[0]!.oidcLinked).toBe(true);
    expect((await auditOf(admin, 'auth.login.oidc'))[0]!.detail).toBe('싱글 사인온 + 2단계 인증');

    // 인정을 켜면 연결된 사람에게는 묻지 않는다
    await policy(admin, { oidcTrustMfa: true });
    expect((await sso(adminClaims)).body.data).toMatchObject({ type: 'session' });
  });

  it('인정을 켰어도 저절로 연결하는 첫 로그인은 TOTP를 묻는다', async () => {
    const admin = await installWithSso({ oidcTrustMfa: true });
    await enrollTotp(admin);
    await setVerified(ADMIN.email, true);
    expect((await sso(adminClaims)).body.data).toMatchObject({ type: 'totp_required' });
  });

  it('요구가 켜져 있으면: 인정 안 함 → 등록부터, 인정함 → 바로. 그때 비밀번호만으로는 못 들어옴', async () => {
    const admin = await installWithSso({ registration: true });
    await enrollTotp(admin);
    await policy(admin, { requireMfa: true });
    const waiting = await sso(ALICE);
    expect(waiting.body.data).toMatchObject({ type: 'session', mfaSetupRequired: true });
    expect((await call('GET', '/core/modules', { token: tokenOf(waiting) })).body).toMatchObject({
      code: 'MFA_SETUP_REQUIRED',
    });

    await policy(admin, { oidcTrustMfa: true });
    expect((await sso(ALICE)).body.data).toMatchObject({ type: 'session', mfaSetupRequired: false });

    const memberId = await createUser(admin);
    const me: NextLogin = { sub: 'm-1', email: MEMBER.email, email_verified: true };
    await setVerified(MEMBER.email, true);
    expect((await sso(me)).status).toBe(200);
    const pw = await call('POST', '/auth/login', { body: MEMBER });
    expect(pw).toMatchObject({ status: 403, body: { code: 'OIDC_REQUIRED' } });

    // 서버 셸 재설정은 인정을 꺼서 새 비밀번호로 들어올 수 있게 한다
    const reset = await runLocalAdminReset(s.runtime.appServices!.db, {
      email: MEMBER.email,
      clearPin: false,
    });
    expect(reset).toMatchObject({ userId: memberId, oidcTrustDisabled: true, passwordLoginEnabled: false });
  }, 60_000);
});

describe('잠김 방지', () => {
  const blocked = {
    status: 400,
    body: { code: 'LAST_LOGIN_METHOD', error: LAST_LOGIN_METHOD_MESSAGE },
  };

  it('연결한 활성 관리자가 있을 때만 비밀번호를 끌 수 있고, 마지막 방법을 없애는 동작은 모두 막힘', async () => {
    const admin = await installWithSso({ registration: true });
    expect(await policy(admin, { passwordLogin: false })).toMatchObject(blocked);
    await sso(ALICE); // 일반 사용자의 연결은 세지 않는다
    expect(await policy(admin, { passwordLogin: false })).toMatchObject(blocked);

    const secondId = await createUser(admin, 'second@example.test', true);
    const second = await passwordLogin('second@example.test', MEMBER.password);
    expect((await linkMine(second, MEMBER.password, { sub: 's1' })).status).toBe(200);
    const grant = await identity(second, { password: MEMBER.password });
    const off = await policy(admin, { passwordLogin: false });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.data).toMatchObject({
      usersWithoutOidc: 1,
      methods: [{ id: 'password' }, { id: 'passkey' }, { id: 'oidc', enabled: true, usable: true }],
    });

    const pin = { pin: ADMIN.pin };
    const target = `/admin/users/${secondId}`;
    expect(await policy(admin, { oidcLogin: false })).toMatchObject(blocked);
    expect(
      await policy(admin, { oidcLogin: false, oidcDisplayName: '', oidcIssuer: '', oidcClientId: '' }),
    ).toMatchObject(blocked);
    for (const change of [{ oidcClientSecret: 'another' }, { oidcClientId: 'another' }])
      expect(await policy(admin, change)).toMatchObject({
        status: 400,
        body: { code: 'OIDC_PROVIDER_LOCKOUT' },
      });
    expect(
      await call('PATCH', target, { token: admin, body: { isActive: false, ...pin } }),
    ).toMatchObject(blocked);
    expect(
      await call('PATCH', target, { token: admin, body: { isAdmin: false, ...pin } }),
    ).toMatchObject(blocked);
    expect(await call('DELETE', target, { token: admin, body: pin })).toMatchObject(blocked);
    expect(await call('DELETE', `${target}/oidc`, { token: admin, body: pin })).toMatchObject(blocked);
    expect((await call('DELETE', '/auth/oidc', { token: second, identity: grant })).status).toBe(400);
    expect((await sso({ sub: 's1' })).status).toBe(200);
    // 이름만 바꾸는 것은 된다
    expect((await policy(admin, { oidcDisplayName: '다른 이름' })).status).toBe(200);
  }, 60_000);

  it('공급자를 바꾸면 한 번 로그인에 성공할 때까지는 쓸 수 있는 방법으로 세지 않는다', async () => {
    const admin = await installWithSso();
    expect((await linkMine(admin, ADMIN.password, { sub: 'a1' })).status).toBe(200);
    await policy(admin, { oidcClientSecret: 'mistyped' });
    expect(await policy(admin, { passwordLogin: false })).toMatchObject(blocked);
    expect((await sso({ sub: 'a1' })).body).toMatchObject({ code: 'OIDC_FAILED' });
    await policy(admin, { oidcClientSecret: idp.clientSecret });
    expect((await sso({ sub: 'a1' })).status).toBe(200);
    expect((await policy(admin, { passwordLogin: false })).status).toBe(200);
  });

  it('관리자가 사용자의 연결을 지움: PIN, 로그인 끊기, 감사 로그, 본인 것은 안 됨', async () => {
    const admin = await installWithSso({ registration: true });
    const alice = tokenOf(await sso(ALICE));
    const list = await users(admin);
    const id = list.find((u) => u.email === ALICE.email)!.id;
    const selfId = list.find((u) => u.isAdmin)!.id;
    expect((await call('DELETE', `/admin/users/${id}/oidc`, { token: admin })).body).toMatchObject({
      code: 'PIN_REQUIRED',
    });
    expect((await call('DELETE', `/admin/users/${selfId}/oidc`, { token: admin })).status).toBe(400);
    expect((await call('DELETE', `/admin/users/${id}/oidc`, { token: alice })).status).toBe(403);
    const done = await call('DELETE', `/admin/users/${id}/oidc`, { token: admin, body: { pin: ADMIN.pin } });
    expect(done.body.data).toEqual({ removed: 1, revokedSessions: 1 });
    expect((await call('GET', '/auth/me', { token: alice })).status).toBe(401);
    expect((await auditOf(admin, 'admin.user.oidc_reset'))[0]!.detail).toContain('연결 1개 지움');
  });
});

describe('내부망 http 공급자 허용', () => {
  /** 이 이름들만 정한 IP로 푼다. 나머지는 원래대로 */
  const resolveTo = (names: Record<string, string[]>) => {
    const real = dns.lookup;
    const fake = (hostname: string, options: dns.LookupAllOptions, cb: LookupAllCallback) => {
      const ips = names[hostname];
      if (!ips) return real(hostname, options, cb);
      const found = ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
      if (options.all) cb(null, found);
      else (cb as unknown as LookupOneCallback)(null, found[0]!.address, found[0]!.family);
    };
    vi.spyOn(dns, 'lookup').mockImplementation(fake as unknown as typeof dns.lookup);
  };
  type LookupAllCallback = (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void;
  type LookupOneCallback = (err: NodeJS.ErrnoException | null, address: string, family: number) => void;
  const HOST = 'authentik.lan';
  const allow = { oidcAllowPrivateHttp: true };
  afterEach(() => vi.restoreAllMocks());

  it('기본은 꺼짐: 내부 http는 켜야, 공인 http는 켜도 안 됨. 켜면 끝까지 로그인되고 감사 로그에 남음', async () => {
    resolveTo({ [HOST]: ['127.0.0.1'] });
    idp.moveTo(HOST);
    const admin = await install();
    const issueOf = async (body: Record<string, unknown>) =>
      (await policy(admin, { ...providerForm(), ...body })).body['issues'];
    expect(await issueOf({})).toEqual([{ field: 'issuer', issue: 'private_http' }]);
    expect(await issueOf({ oidcIssuer: 'http://192.168.0.10:9000' })).toEqual([
      { field: 'issuer', issue: 'private_http' },
    ]);
    for (const oidcIssuer of ['http://id.example.test', 'http://8.8.8.8:9000', 'http://[2001:db8::1]'])
      expect(await issueOf({ ...allow, oidcIssuer })).toEqual([{ field: 'issuer', issue: 'insecure' }]);
    expect(idp.seen).toEqual([]); // 막힌 주소에는 물어보지도 않는다

    // 켜는 것도 PIN이 필요하다
    expect((await call('PUT', '/admin/security', { token: admin, body: allow })).body).toMatchObject({
      code: 'PIN_REQUIRED',
    });
    const saved = await policy(admin, { ...providerForm(), ...allow, registration: true });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data).toMatchObject({
      policy: allow,
      oidc: { usesPrivateHttp: true },
    });
    expect((await auditOf(admin, 'admin.security.update'))[0]!.detail).toContain('내부망 http 공급자 허용 켬');
    expect((await sso({ ...ALICE, userinfoOnly: true })).status).toBe(200);
    const port = new URL(idp.issuer).port;
    expect(new Set(idp.seen)).toEqual(
      new Set(
        ['/.well-known/openid-configuration', '/authorize', '/token', '/jwks', '/userinfo'].map(
          (p) => `${HOST}:${port} ${p}`,
        ),
      ),
    );
  });

  it('진짜 공급자를 내부망 이름으로', async () => {
    resolveTo({ [HOST]: ['127.0.0.1'] });
    const admin = await install();
    const real = await startTestProvider({
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      redirectUris: [`${s.url}/auth/oidc/callback`],
      accounts: [{ sub: 'u1', email: 'real@example.test', email_verified: true }],
      hostname: HOST,
    });
    try {
      const saved = await policy(admin, { ...providerForm(real.issuer), ...allow, registration: true });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      const browser = new Browser();
      const start = await call('POST', '/auth/oidc/start', { browser, body: {} });
      let url = (start.body.data as { url: string }).url;
      expect(url.startsWith(`http://${HOST}:`)).toBe(true);
      for (let i = 0; i < 10 && !url.startsWith(s.url); i++) {
        const res = await browser.fetch(
          url,
          url.includes('/interaction/') ? { method: 'POST', body: new URLSearchParams({ account: 'u1' }) } : {},
        );
        url = new URL(res.headers.get('location')!, url).href;
      }
      expect(await finish(browser, await returnTo(browser, url))).toMatchObject({
        status: 200,
        body: { data: { type: 'session', email: 'real@example.test' } },
      });
    } finally {
      await real.close();
    }
  }, 60_000);

  it('Tailscale: 100.64.0.0/10과 .ts.net 이름, 이 범위로 풀리는 이름', async () => {
    const admin = await install();
    // 시험에서 100.64.x에 실제로 연결할 수는 없으니 주소 규칙만 따로 본다

    resolveTo({
      [HOST]: ['100.100.1.2'],
      'idp.tail1234.ts.net': ['100.100.1.2', 'fd7a:115c:a1e0::1'],
      'funnel.tail1234.ts.net': ['203.0.113.5'],
      'cgnat.lan': ['100.128.0.1'],
    });
    for (const host of ['100.64.0.1:9000', '100.127.255.254', HOST, 'idp.tail1234.ts.net']) {
      await expect(assertAllowed(`http://${host}/authorize`, true), host).resolves.toBeUndefined();
      await expect(assertAllowed(`http://${host}/authorize`, false), host).rejects.toMatchObject({ refusal: 'insecure' });
    }
    for (const host of ['funnel.tail1234.ts.net', 'cgnat.lan'])
      await expect(assertAllowed(`http://${host}/authorize`, true), host).rejects.toMatchObject({ refusal: 'public_address' });
    await expect(assertAllowed('http://100.128.0.1/authorize', true)).rejects.toMatchObject({ refusal: 'insecure' });

    // 스위치가 꺼져 있으면 보안 탭도 내부망 주소로 알린다
    const off = await policy(admin, { ...providerForm(), oidcIssuer: 'http://100.64.0.1:9000' });
    expect(off.body['issues']).toEqual([{ field: 'issuer', issue: 'private_http' }]);

    // 끝까지: 이름은 .ts.net, 연결은 이 컴퓨터의 가짜 공급자
    resolveTo({ 'idp.tail1234.ts.net': ['127.0.0.1'] });
    idp.moveTo('idp.tail1234.ts.net');
    expect((await policy(admin, { ...providerForm(), ...allow, registration: true })).status).toBe(200);
    expect((await sso(ALICE)).status).toBe(200);
  });

  it('이름이 공인 IP로 풀리면(하나라도) 연결하지 않는다 — 저장할 때도, 나중에 바뀌어도', async () => {
    idp.moveTo(HOST);
    const admin = await install();
    const save = () => policy(admin, { ...providerForm(), ...allow, registration: true });
    for (const ips of [['203.0.113.5'], ['127.0.0.1', '203.0.113.5'], ['127.0.0.1', '2001:db8::5']]) {
      resolveTo({ [HOST]: ips });
      expect((await save()).body).toMatchObject({
        code: 'OIDC_DISCOVERY_FAILED',
        reason: 'public_address',
        found: idp.issuer,
      });
    }
    expect(idp.seen).toEqual([]);
    // 저장한 뒤에 DNS가 바뀌면 토큰(과 시크릿)을 보내지 않는다
    resolveTo({ [HOST]: ['127.0.0.1'] });
    expect((await save()).status).toBe(200);
    const { browser, callback } = await toCallback(ALICE);
    resolveTo({ [HOST]: ['203.0.113.5'] });
    expect((await finish(browser, await returnTo(browser, callback))).body).toMatchObject({ code: 'OIDC_FAILED' });
    expect(idp.seen.some((p) => p.endsWith('/token'))).toBe(false);
  });

  it('discovery가 알려 준 끝점도 같은 규칙: 공인 http는 늘 거절, 내부 http는 켰을 때만', async () => {
    resolveTo({ [HOST]: ['127.0.0.1'], 'evil.lan': ['203.0.113.5'] });
    const admin = await install();
    const local = new URL(idp.issuer);
    const names = ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'userinfo_endpoint'];
    const refusal = async (body: Record<string, unknown>) => {
      const r = await policy(admin, { ...providerForm(), ...body });
      return [r.body.code, r.body['reason'], r.body['found']];
    };
    for (const name of names) {
      idp.endpoints = { [name]: 'http://id.example.test/x' };
      expect(await refusal(allow)).toEqual(['OIDC_DISCOVERY_FAILED', 'insecure_endpoint', 'http://id.example.test']);
      idp.endpoints = { [name]: 'http://evil.lan/x' };
      expect(await refusal(allow)).toEqual(['OIDC_DISCOVERY_FAILED', 'public_address', 'http://evil.lan']);
      idp.endpoints = { [name]: `http://${HOST}:${local.port}/x` };
      expect(await refusal({})).toEqual([
        'OIDC_DISCOVERY_FAILED',
        'insecure_endpoint',
        `http://${HOST}:${local.port}`,
      ]);
    }
    // 발급자는 허용이 필요 없는 주소인데 끝점만 내부 http인 공급자도, 끄면 숨긴다
    idp.endpoints = { token_endpoint: `http://${HOST}:${local.port}/token` };
    expect((await policy(admin, { ...providerForm(), ...allow })).status).toBe(200);
    expect(await loginOptions()).toMatchObject({ oidc: { displayName: '우리집 계정' } });
    const off = await policy(admin, { oidcAllowPrivateHttp: false });
    expect(off.body.data).toMatchObject({ oidc: { usesPrivateHttp: true } });
    expect(await loginOptions()).toMatchObject({ oidc: null });
  });

  it('끄면 로그인 단추를 숨기고 쓸 수 있는 방법에서 빼며, 유일한 방법이면 끌 수 없다', async () => {
    resolveTo({ [HOST]: ['127.0.0.1'] });
    idp.moveTo(HOST);
    const admin = await install();
    expect((await policy(admin, { ...providerForm(), ...allow })).status).toBe(200);
    expect((await linkMine(admin, ADMIN.password, { sub: 'a1' })).status).toBe(200);

    const usable = (r: Reply) =>
      (r.body.data as { methods: { id: string; usable: boolean }[] }).methods.find((m) => m.id === 'oidc')!.usable;
    const off = await policy(admin, { oidcAllowPrivateHttp: false });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.data).toMatchObject({ policy: { oidcLogin: true }, oidc: { usesPrivateHttp: true } });
    expect(usable(off)).toBe(false);
    expect(await loginOptions()).toMatchObject({ oidc: null });
    expect((await call('POST', '/auth/oidc/start', { body: {} })).body).toMatchObject({ code: 'OIDC_LOGIN_DISABLED' });
    expect((await policy(admin, { passwordLogin: false })).body).toMatchObject({ code: 'LAST_LOGIN_METHOD' });
    // 공급자를 건드리지 않은 다른 설정은 저장된다
    expect((await policy(admin, { registration: true })).status).toBe(200);

    // 다시 켜면 확인된 설정 그대로 쓸 수 있고, 이제 비밀번호를 끄면 허용을 끌 수 없다
    const on = await policy(admin, allow);
    expect(usable(on)).toBe(true);
    expect((await policy(admin, { passwordLogin: false })).status).toBe(200);
    expect(await policy(admin, { oidcAllowPrivateHttp: false })).toMatchObject({
      status: 400,
      body: { code: 'OIDC_PRIVATE_HTTP_LOCKOUT', error: OIDC_PRIVATE_HTTP_LOCKOUT_MESSAGE },
    });
    expect((await sso({ sub: 'a1' })).status).toBe(200);
    // 비밀번호를 다시 켜면 끌 수 있다
    expect((await policy(admin, { passwordLogin: true, oidcAllowPrivateHttp: false })).status).toBe(200);
  }, 60_000);

  it('흐름 쿠키: 앱을 http로 열면 Secure 없이, https로 열면 Secure로 (공급자가 http여도)', async () => {
    resolveTo({ [HOST]: ['127.0.0.1'] });
    idp.moveTo(HOST);
    const admin = await install();
    await policy(admin, { ...providerForm(), ...allow, passkeyOrigins: ['https://home.example.test'] });
    const cookieFrom = async (origin: string) => {
      const res = await fetch(`${s.url}/auth/oidc/start`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      return res.headers.getSetCookie()[0]!;
    };
    expect(await cookieFrom(s.url)).not.toMatch(/; Secure/i);
    const secure = await cookieFrom('https://home.example.test');
    expect(secure).toMatch(/; Secure/i);
    expect(secure).toMatch(/; SameSite=Lax/i);
  });
});

const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

describe('SQLite·실제 PostgreSQL에서도 같은 흐름 (싱글 사인온)', () => {
  it.each(['sqlite', 'postgres'] as const)('%s: 마이그레이션·가입·저절로 연결·잠김 방지·해제', async (kind) => {
    if (kind === 'postgres' && !TEST_POSTGRES_URL) return; // TEST_POSTGRES_URL이 있을 때만 (실제 서버)
    const core = await import('@fieldstack/core');
    let pgAdmin: InstanceType<typeof core.PostgresProvider> | null = null;
    const pgName = `fs_oidc_${Date.now().toString(36)}`;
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
      const admin = await install(
        kind === 'sqlite'
          ? { provider: 'sqlite', sqlitePath: 'db/fieldstack.db' }
          : { provider: 'postgres', url: pgUrl },
      );
      expect((await policy(admin, { ...providerForm(), registration: true })).status).toBe(200);
      expect((await sso(ALICE)).status).toBe(200);
      const alice = tokenOf(await sso(ALICE));
      const mine = (await call('GET', '/auth/oidc', { token: alice })).body.data as {
        linked: { createdAt: string; lastUsedAt: string };
        confirmMethods: { password: boolean };
      };
      // 화면이 읽을 수 있는 날짜인지, 비밀번호가 없는 계정으로 적혔는지 (두 DB 모두)
      for (const at of [mine.linked.createdAt, mine.linked.lastUsedAt])
        expect(Math.abs(new Date(at).getTime() - Date.now())).toBeLessThan(60_000);
      expect(mine.confirmMethods.password).toBe(false);

      await setVerified(ADMIN.email, true);
      expect((await sso(adminClaims)).body.data).toMatchObject({ isAdmin: true });
      expect((await policy(admin, { passwordLogin: false })).status).toBe(200);
      expect((await policy(admin, { oidcLogin: false })).body).toMatchObject({ code: 'LAST_LOGIN_METHOD' });
      expect((await policy(admin, { passwordLogin: true })).status).toBe(200);
      const grant = await identity(admin, { password: ADMIN.password });
      expect((await call('DELETE', '/auth/oidc', { token: admin, identity: grant })).status).toBe(200);

      // 다시 연결하고 토큰 없이 돌아와도 같은 로그인이 이어진다
      const again = await toCallback(adminClaims, { path: '/auth/oidc/link/start', token: admin, identity: grant });
      const resumed = await finish(again.browser, await returnTo(again.browser, again.callback));
      expect(resumed.body.data).toMatchObject({ type: 'linked', login: { email: ADMIN.email, isAdmin: true, remember: false } });
      const { tokens } = (resumed.body.data as { login: { tokens: { accessToken: string; refreshToken: string } } }).login;
      expect((await call('GET', '/auth/me', { token: tokens.accessToken })).status).toBe(200);
      expect((await call('POST', '/auth/refresh', { body: { refreshToken: tokens.refreshToken } })).status).toBe(200);
    } finally {
      await s.close().catch(() => undefined);
      if (pgAdmin) {
        await pgAdmin.query(`DROP DATABASE IF EXISTS ${pgName} WITH (FORCE)`);
        await pgAdmin.disconnect();
      }
    }
  }, 60_000);
});
