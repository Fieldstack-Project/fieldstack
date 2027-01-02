import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { getSettings } from '../config/settings';
import { defaultRuntimeDeps } from '../runtime';
import { InviteLinkService, InviteRefused } from '../security/invite-links';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';
import {
  ADMIN,
  createHarness,
  DB_INPUT,
  postComplete,
  type Harness,
  type Server,
} from '../test-support/runtime-harness';
import { SoftAuthenticator } from '../test-support/soft-authenticator';

// 초대 링크 가입 (결정 #28 바뀜 줄): 회원가입이 꺼져 있어도 링크로 가입, 기간·횟수·취소, 미리 정한 이메일,
// 비밀번호·패스키, 시도 제한, 감사 로그, 2단계 인증 요구, 화이트리스트 없애기 마이그레이션.

const DAY = 24 * 60 * 60_000;
const PASSWORD = 'Guest-Pass-2026!';

let h: Harness;
let s: Server;
let origin: string;

beforeEach(async () => {
  h = await createHarness();
  s = await h.start();
  origin = s.url.replace('127.0.0.1', 'localhost');
});

afterEach(async () => {
  vi.useRealTimers();
  await h.cleanup();
});

interface Reply {
  status: number;
  body: Record<string, unknown> & { data?: Record<string, unknown> };
}

async function call(
  method: string,
  pathname: string,
  o: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const res = await fetch(`${origin}${pathname}`, {
    method,
    headers: {
      Origin: origin,
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...o.headers,
    },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Reply['body'] };
}

async function signIn(email: string, password: string) {
  const r = await call('POST', '/auth/login', { body: { email, password } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data as {
    type: string;
    isAdmin: boolean;
    mfaSetupRequired: boolean;
    tokens: { accessToken: string };
  };
}

async function install(db: unknown = DB_INPUT): Promise<string> {
  const r = await postComplete(s.url, { admin: ADMIN, db });
  expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
  return (await signIn(ADMIN.email, ADMIN.password)).tokens.accessToken;
}

const policy = async (token: string, body: Record<string, unknown>) => {
  const r = await call('PUT', '/admin/security', { token, body: { ...body, pin: ADMIN.pin } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};

interface Made {
  invite: { id: string; status: string; maxUses: number; usedCount: number; email: string | null };
  token: string;
  url: string | null;
}

async function makeInvite(token: string, body: Record<string, unknown> = {}): Promise<Made> {
  const r = await call('POST', '/admin/invite-links', {
    token,
    body: { expiresInDays: 7, maxUses: 1, ...body },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as unknown as Made;
}

const check = (token: string) => call('POST', '/auth/invite/check', { body: { token } });
const register = (token: string, email: string, more: Record<string, unknown> = {}) =>
  call('POST', '/auth/invite/register', {
    body: { token, email, displayName: '손님', password: PASSWORD, ...more },
  });

async function passkeySignup(token: string, email: string, device = new SoftAuthenticator()) {
  const start = await call('POST', '/auth/invite/passkey/options', {
    body: { token, email, displayName: '패스키 손님' },
  });
  if (start.status !== 200) return start;
  const { challengeId, options } = start.body.data as unknown as {
    challengeId: string;
    options: Parameters<SoftAuthenticator['create']>[0];
  };
  return call('POST', '/auth/invite/passkey/verify', {
    body: { token, challengeId, response: device.create(options, { origin }), name: '손님 기기' },
  });
}

async function inviteList(token: string) {
  const r = await call('GET', '/admin/invite-links', { token });
  return (r.body.data as unknown as { invites: Made['invite'][] }).invites;
}

async function auditOf(token: string, action: string) {
  const r = await call('GET', `/admin/audit?action=${action}&pageSize=50`, { token });
  return (
    r.body.data as unknown as {
      items: { result: string; actorEmail: string | null; target: string | null; detail: string }[];
    }
  ).items;
}

async function userRow(email: string) {
  const [row] = await s.runtime.appServices!.db.query<{
    display_name: string | null;
    email_verified: boolean;
    is_admin: boolean;
    is_active: boolean;
    is_temp_password: boolean;
  }>(
    'SELECT display_name, email_verified, is_admin, is_active, is_temp_password FROM users WHERE email = $1',
    [email],
  );
  return row;
}

describe('초대 링크로 가입', () => {
  it('회원가입이 꺼져 있어도 링크로 가입한다: 일반 사용자·이메일 확인 안 됨, 1회면 다시 못 씀, 토큰은 해시로만', async () => {
    const admin = await install();
    expect((await call('GET', '/auth/methods')).body.data).toMatchObject({ registration: false });
    expect(
      (await call('POST', '/auth/register', { body: { email: 'a@b.test', password: PASSWORD } }))
        .body,
    ).toMatchObject({ code: 'REGISTRATION_DISABLED' });

    // 만들기에는 PIN이 필요 없다. 일반 사용자는 만들 수 없다
    const { invite, token, url } = await makeInvite(admin, { note: '가족' });
    expect(url).toBeNull(); // 공개 주소를 정하지 않음 → 화면이 지금 연 주소로 만든다
    expect(invite).toMatchObject({ status: 'active', maxUses: 1, usedCount: 0, email: null });
    expect((await check(token)).body.data).toMatchObject({
      email: null,
      passwordLogin: true,
      passkeyLogin: false,
      passkeyIssue: null,
    });

    // 관리자 표시를 끼워 넣어도 일반 사용자. 약한 비밀번호·이름 없음은 링크를 쓰지 않고 거절
    expect((await register(token, 'guest@example.test', { password: 'short' })).body).toMatchObject(
      { code: 'WEAK_PASSWORD' },
    );
    expect((await register(token, 'guest@example.test', { displayName: ' ' })).status).toBe(400);
    const ok = await register(token, 'Guest@Example.test', { isAdmin: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({ email: 'guest@example.test', emailVerified: false });
    expect(await userRow('guest@example.test')).toEqual({
      display_name: '손님',
      email_verified: false,
      is_admin: false,
      is_active: true,
      is_temp_password: false,
    });
    const guest = await signIn('guest@example.test', PASSWORD);
    expect(guest).toMatchObject({ type: 'session', isAdmin: false });
    expect(
      (await call('GET', '/auth/me', { token: guest.tokens.accessToken })).body.data,
    ).toMatchObject({ displayName: '손님', emailVerified: false });

    // 다 쓴 링크
    expect((await check(token)).body).toMatchObject({ code: 'INVITE_USED_UP' });
    expect((await register(token, 'second@example.test')).status).toBe(410);
    expect((await inviteList(admin))[0]).toMatchObject({ status: 'used_up', usedCount: 1 });

    // 초대 관리는 관리자만
    const asGuest = { token: guest.tokens.accessToken };
    expect((await call('GET', '/admin/invite-links', asGuest)).status).toBe(403);
    expect(
      (
        await call('POST', '/admin/invite-links', {
          ...asGuest,
          body: { expiresInDays: 7, maxUses: 1 },
        })
      ).status,
    ).toBe(403);
    expect((await call('DELETE', `/admin/invite-links/${invite.id}`, asGuest)).status).toBe(403);
    expect((await call('GET', '/admin/invite-links')).status).toBe(401);

    // 원문 토큰·비밀번호는 DB(감사 로그 포함) 어디에도 없다
    const { db } = s.runtime.appServices!;
    const dump = JSON.stringify([
      await db.query('SELECT * FROM invite_links'),
      await db.query('SELECT * FROM audit_log'),
      await db.query('SELECT * FROM auth_attempts'),
    ]);
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(PASSWORD);
    expect(JSON.stringify(await inviteList(admin))).not.toContain('token');

    expect((await auditOf(admin, 'admin.invite_link.create'))[0]).toMatchObject({
      actorEmail: ADMIN.email,
      target: `invite:${invite.id} "가족"`,
      detail: '7일, 1회, 이메일 정하지 않음',
    });
    const signups = await auditOf(admin, 'auth.register');
    expect(signups.map((i) => [i.result, i.actorEmail, i.detail])).toEqual([
      ['failure', 'second@example.test', '초대 링크 — 다 쓴 초대 링크'],
      ['success', 'guest@example.test', '초대 링크 "가족" — 비밀번호로 가입, 이메일 확인 안 됨'],
    ]);
  }, 60_000);

  it('여러 번 쓰는 링크는 정한 횟수까지, 취소한 링크·기간이 지난 링크·없는 링크는 이유와 함께 거절', async () => {
    const admin = await install();
    const many = await makeInvite(admin, { maxUses: 2 });
    expect((await register(many.token, 'one@example.test')).status).toBe(201);
    expect((await inviteList(admin))[0]).toMatchObject({ status: 'active', usedCount: 1 });
    // 이미 있는 이메일은 횟수를 쓰지 않는다
    expect((await register(many.token, 'ONE@example.test')).body).toMatchObject({
      code: 'EMAIL_TAKEN',
    });
    expect((await inviteList(admin))[0]).toMatchObject({ usedCount: 1 });
    expect((await register(many.token, 'two@example.test')).status).toBe(201);
    expect((await register(many.token, 'three@example.test')).body).toMatchObject({
      code: 'INVITE_USED_UP',
    });

    const cancelled = await makeInvite(admin);
    expect(
      (await call('DELETE', `/admin/invite-links/${cancelled.invite.id}`, { token: admin })).status,
    ).toBe(200);
    expect((await check(cancelled.token)).body).toMatchObject({ code: 'INVITE_REVOKED' });
    expect((await register(cancelled.token, 'four@example.test')).body).toMatchObject({
      code: 'INVITE_REVOKED',
    });
    // 두 번 취소해도 기록은 한 줄
    await call('DELETE', `/admin/invite-links/${cancelled.invite.id}`, { token: admin });
    expect(await auditOf(admin, 'admin.invite_link.revoke')).toHaveLength(1);

    const old = await makeInvite(admin, { expiresInDays: 1 });
    vi.useFakeTimers({ now: Date.now() + DAY - 60_000, toFake: ['Date'] });
    expect((await check(old.token)).status).toBe(200);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await check(old.token)).body).toMatchObject({ code: 'INVITE_EXPIRED' });
    expect((await register(old.token, 'five@example.test')).body).toMatchObject({
      code: 'INVITE_EXPIRED',
    });
    vi.useRealTimers();
    expect((await check('not-a-real-token')).body).toMatchObject({ code: 'INVITE_INVALID' });

    // 만들 때 값 검사
    for (const body of [
      { expiresInDays: 0, maxUses: 1 },
      { expiresInDays: 91, maxUses: 1 },
      { expiresInDays: 7, maxUses: 0 },
      { expiresInDays: 7, maxUses: 1, email: 'nope' },
    ]) {
      expect((await call('POST', '/admin/invite-links', { token: admin, body })).status).toBe(400);
    }
  }, 60_000);

  it('이메일을 미리 정한 초대: 그 이메일로만, 늘 1회, "확인됨"으로', async () => {
    const admin = await install();
    const { invite, token } = await makeInvite(admin, { email: 'Mom@Example.test', maxUses: 9 });
    expect(invite).toMatchObject({ email: 'mom@example.test', maxUses: 1 });
    expect((await check(token)).body.data).toMatchObject({ email: 'mom@example.test' });
    const other = await register(token, 'other@example.test');
    expect(other.status).toBe(403);
    expect(other.body).toMatchObject({ code: 'INVITE_EMAIL_MISMATCH' });
    const ok = await register(token, 'mom@example.test');
    expect(ok.body.data).toMatchObject({ emailVerified: true });
    expect(await userRow('mom@example.test')).toMatchObject({
      email_verified: true,
      is_admin: false,
    });
    // 이미 계정이 있는 이메일로는 초대를 만들 수 없다
    expect(
      (
        await call('POST', '/admin/invite-links', {
          token: admin,
          body: { expiresInDays: 7, maxUses: 1, email: 'MOM@example.test' },
        })
      ).body,
    ).toMatchObject({ code: 'EMAIL_TAKEN' });
  }, 60_000);

  it('없는 토큰을 이어서 넣으면 잠기고, 잠긴 동안에는 맞는 링크도 거절', async () => {
    const admin = await install();
    const { token } = await makeInvite(admin);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await check(`guess-${i}`)).status);
    expect(statuses).toEqual([404, 404, 404, 404, 429]);
    expect((await register(token, 'guest@example.test')).status).toBe(429);
    expect((await auditOf(admin, 'auth.register'))[0]).toMatchObject({
      result: 'failure',
      detail: '초대 링크 — 시도 제한으로 잠김',
    });
  }, 60_000);

  it('이메일의 대소문자를 다르게 적어도 로그인되고, 대소문자만 다른 계정을 또 만들 수 없다', async () => {
    const admin = await install();
    const made = await makeInvite(admin);
    expect((await register(made.token, 'Guest@Example.Test')).status).toBe(201);
    await signIn('Guest@Example.Test', PASSWORD); // 가입할 때 적은 그대로
    await signIn('guest@example.test', PASSWORD);

    const again = await call('POST', '/admin/users', { token: admin, body: { email: 'GUEST@example.test' } });
    expect(again.status).toBe(409);
    const other = await call('POST', '/admin/users', { token: admin, body: { email: 'Other@Example.Test' } });
    expect(other.body.data).toMatchObject({ email: 'other@example.test' });

    // 예전에 만들어진 대소문자만 다른 두 계정: 똑같이 적은 쪽만, 어느 쪽인지 모르면 거절
    const { db } = s.runtime.appServices!;
    await db.query(
      `INSERT INTO users (email, password_hash) SELECT 'GUEST@EXAMPLE.TEST', password_hash FROM users WHERE email = 'guest@example.test'`,
    );
    await signIn('GUEST@EXAMPLE.TEST', PASSWORD);
    expect((await call('POST', '/auth/login', { body: { email: 'Guest@Example.Test', password: PASSWORD } })).status).toBe(401);
  }, 60_000);

  it('공개 주소를 정해 두면 링크를 그 주소로 만든다', async () => {
    await install();
    const { db } = s.runtime.appServices!;
    const [me] = await db.query<{ id: string }>('SELECT id FROM users');
    const made = await new InviteLinkService(db, 'https://fs.example.test/').create(
      { expiresInDays: 1, maxUses: 1, note: '', email: '' },
      me!.id,
    );
    expect(made.url).toBe(`https://fs.example.test/#invite/${made.token}`);
  }, 60_000);
});

describe('패스키로 초대 가입', () => {
  /** 관리자 패스키를 등록하고 비밀번호 로그인을 끈다 */
  async function passkeyOnly(admin: string) {
    await policy(admin, { passkeyLogin: true });
    const confirm = await call('POST', '/auth/passkey/confirm', {
      token: admin,
      body: { password: ADMIN.password },
    });
    const identity = { 'X-Identity-Token': (confirm.body.data as { token: string }).token };
    const start = await call('POST', '/auth/passkey/register/options', {
      token: admin,
      headers: identity,
    });
    const { challengeId, options } = start.body.data as unknown as {
      challengeId: string;
      options: Parameters<SoftAuthenticator['create']>[0];
    };
    const done = await call('POST', '/auth/passkey/register/verify', {
      token: admin,
      headers: identity,
      body: {
        challengeId,
        response: new SoftAuthenticator().create(options, { origin }),
        name: '관리자 기기',
      },
    });
    expect(done.status).toBe(201);
    await policy(admin, { passwordLogin: false, requireMfa: true });
  }

  it('비밀번호 로그인이 꺼져 있고 2단계 인증 요구가 켜져 있어도: 가입 → 바로 로그인, 요구를 채운 것으로 봄', async () => {
    const admin = await install();
    await passkeyOnly(admin);
    const { token } = await makeInvite(admin, { maxUses: 5 });
    expect((await check(token)).body.data).toMatchObject({
      passwordLogin: false,
      passkeyLogin: true,
      passkeyIssue: null,
    });
    expect((await register(token, 'guest@example.test')).body).toMatchObject({
      code: 'PASSWORD_LOGIN_DISABLED',
    });

    const device = new SoftAuthenticator();
    const done = await passkeySignup(token, 'Guest@example.test', device);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    const { tokens } = done.body.data as { tokens: { accessToken: string } };
    expect(done.body.data).toMatchObject({
      email: 'guest@example.test',
      isAdmin: false,
      isTempPassword: false,
    });
    expect(
      (await call('GET', '/auth/me', { token: tokens.accessToken })).body.data,
    ).toMatchObject({ displayName: '패스키 손님', passkeyCount: 1, mfaSetupRequired: false });
    expect((await call('GET', '/core/modules', { token: tokens.accessToken })).status).toBe(200);
    expect(await userRow('guest@example.test')).toMatchObject({ email_verified: false });

    // 만든 패스키로 다시 로그인
    const start = await call('POST', '/auth/passkey/login/options');
    const login = start.body.data as unknown as {
      challengeId: string;
      options: { challenge: string };
    };
    const again = await call('POST', '/auth/passkey/login/verify', {
      body: { challengeId: login.challengeId, response: device.get(login.options, { origin }) },
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect((await inviteList(admin))[0]).toMatchObject({ usedCount: 1 });
    expect((await auditOf(admin, 'auth.register'))[0]!.detail).toBe(
      '초대 링크 — 패스키 "손님 기기"로 가입하고 바로 로그인, 이메일 확인 안 됨',
    );
  }, 60_000);

  it('다른 초대의 챌린지·두 번 쓴 챌린지·가입 도중 취소·패스키를 쓸 수 없는 주소는 거절하고 계정을 남기지 않는다', async () => {
    const admin = await install();
    const first = await makeInvite(admin);
    expect(
      (
        await call('POST', '/auth/invite/passkey/options', {
          body: { token: first.token, email: 'x@example.test', displayName: 'x' },
        })
      ).body,
    ).toMatchObject({ code: 'PASSKEY_LOGIN_DISABLED' });
    await policy(admin, { passkeyLogin: true });

    const begin = async (token: string) => {
      const r = await call('POST', '/auth/invite/passkey/options', {
        body: { token, email: 'x@example.test', displayName: 'x' },
      });
      const data = r.body.data as unknown as {
        challengeId: string;
        options: Parameters<SoftAuthenticator['create']>[0];
      };
      return {
        challengeId: data.challengeId,
        response: new SoftAuthenticator().create(data.options, { origin }),
        name: 'x',
      };
    };
    const finish = (token: string, body: Record<string, unknown>) =>
      call('POST', '/auth/invite/passkey/verify', { body: { token, ...body } });

    const second = await makeInvite(admin);
    const forFirst = await begin(first.token);
    expect((await finish(second.token, forFirst)).body).toMatchObject({ code: 'PASSKEY_EXPIRED' });
    expect((await finish(first.token, forFirst)).body).toMatchObject({ code: 'PASSKEY_EXPIRED' });

    const revokedMeanwhile = await begin(second.token);
    await call('DELETE', `/admin/invite-links/${second.invite.id}`, { token: admin });
    expect((await finish(second.token, revokedMeanwhile)).body).toMatchObject({
      code: 'INVITE_REVOKED',
    });

    // http + 이름: 패스키를 쓸 수 없는 주소 — 이유를 알린다
    const insecure = { headers: { Origin: 'http://fs.home.test' } };
    expect(
      (await call('POST', '/auth/invite/check', { body: { token: first.token }, ...insecure })).body
        .data,
    ).toMatchObject({ passkeyLogin: true, passkeyIssue: 'insecure' });
    expect(
      (
        await call('POST', '/auth/invite/passkey/options', {
          body: { token: first.token, email: 'x@example.test', displayName: 'x' },
          ...insecure,
        })
      ).body,
    ).toMatchObject({ code: 'PASSKEY_ADDRESS', issue: 'insecure' });

    expect(await userRow('x@example.test')).toBeUndefined();
    expect((await inviteList(admin)).map((i) => i.usedCount)).toEqual([0, 0]);
  }, 60_000);

  it('비밀번호로 가입한 사람은 2단계 인증 요구가 켜져 있으면 등록 화면으로', async () => {
    const admin = await install();
    await passkeyOnly(admin);
    await policy(admin, { passwordLogin: true });
    const { token } = await makeInvite(admin);
    expect((await register(token, 'guest@example.test')).status).toBe(201);
    const guest = await signIn('guest@example.test', PASSWORD);
    expect(guest.mfaSetupRequired).toBe(true);
    expect((await call('GET', '/core/modules', { token: guest.tokens.accessToken })).status).toBe(
      403,
    );
  }, 60_000);
});

const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

describe('SQLite·실제 PostgreSQL에서도 같은 흐름 (초대 링크)', () => {
  it.each(['sqlite', 'postgres'] as const)(
    '%s: 만들기·비밀번호 가입·패스키 가입·동시 사용·취소·만든 관리자가 지워져도 남음',
    async (kind) => {
      if (kind === 'postgres' && !TEST_POSTGRES_URL) return; // TEST_POSTGRES_URL이 있을 때만 (실제 서버)
      const core = await import('@fieldstack/core');
      let pgAdmin: InstanceType<typeof core.PostgresProvider> | null = null;
      const pgName = `fs_invite_${Date.now().toString(36)}`;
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
        const { db, inviteLinks, userAuth } = s.runtime.appServices!;

        const made = await makeInvite(admin, { maxUses: 3, note: '실제 DB' });
        expect((await register(made.token, 'pw@example.test')).status).toBe(201);
        expect((await passkeySignup(made.token, 'pk@example.test')).status).toBe(201);

        // 마지막 한 번을 여러 명이 동시에 — 한 명만
        const race = await Promise.allSettled(
          Array.from({ length: 6 }, async (_, i) => {
            const email = `race${i}@example.test`;
            const insert = await userAuth.prepareMember({
              email,
              displayName: null,
              password: null,
              emailVerified: false,
            });
            return inviteLinks.redeem(made.invite.id, email, insert);
          }),
        );
        expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        for (const r of race) {
          if (r.status === 'rejected') expect((r.reason as InviteRefused).reason).toBe('used_up');
        }
        const [listed] = await inviteList(admin);
        expect(listed).toMatchObject({ status: 'used_up', usedCount: 3, maxUses: 3 });

        // 가입이 실패하면 횟수도 되돌아간다
        const single = await makeInvite(admin);
        await expect(
          inviteLinks.redeem(single.invite.id, 'fail@example.test', async () => {
            throw new Error('simulated');
          }),
        ).rejects.toThrow('simulated');
        expect(await inviteLinks.find(single.invite.id)).toMatchObject({ usedCount: 0 });
        const left = new Date((await inviteLinks.find(single.invite.id))!.expiresAt).getTime();
        expect(Math.abs(left - Date.now() - 7 * DAY)).toBeLessThan(60_000);

        // 초대를 만든 관리자가 지워져도 링크 기록은 남는다
        const other = await userAuth.createUser('admin2@example.test', PASSWORD, false, true);
        const orphan = await inviteLinks.create(
          { expiresInDays: 1, maxUses: 1, note: '', email: '' },
          other,
        );
        await userAuth.deleteUser(other);
        expect(await inviteLinks.find(orphan.invite.id)).toMatchObject({
          createdBy: null,
          status: 'active',
        });
        if (kind === 'postgres') {
          const [v] = await db.query<{ v: string }>(
            "SELECT current_setting('server_version') AS v",
          );
          console.log(`[invite-links] 실제 PostgreSQL ${v?.v ?? '?'} 에서 통과`);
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

describe('마이그레이션 017 — 화이트리스트 없애기', () => {
  const CORE_DIR = path.join(__dirname, '..', 'migrations', 'core');

  it.each([
    ['sqlite', 'open', 'true'],
    ['sqlite', 'whitelist', 'false'],
    ['postgres', 'open', 'true'],
    ['postgres', 'whitelist', 'false'],
    ['postgres', 'off', 'false'],
    ['postgres', null, null],
  ] as const)('%s: 회원가입 "%s" → %s, 표는 지우고 계정은 그대로', async (kind, before, after) => {
    const { FileMigrationRunner, SqliteProvider } = await import('@fieldstack/core');
    const oldDir = path.join(h.tmp, 'core-before-017');
    fs.mkdirSync(oldDir);
    for (const f of fs.readdirSync(CORE_DIR).filter((n) => n < '017'))
      fs.copyFileSync(path.join(CORE_DIR, f), path.join(oldDir, f));
    const pg = kind === 'postgres' ? await createTestPg() : null;
    const db: DbProvider = pg
      ? pgliteProvider(pg)
      : new SqliteProvider({ connectionString: path.join(h.tmp, 'old.db') });
    await db.connect();
    try {
      await new FileMigrationRunner(db, 'core', oldDir).run();
      await db.query("INSERT INTO users (email, password_hash) VALUES ('old@example.test', 'x')");
      await db.query(
        "INSERT INTO whitelist_rules (type, value) VALUES ('email', 'old@example.test')",
      );
      if (before)
        await db.query(
          "INSERT INTO system_settings (key, value) VALUES ('auth.registration', $1)",
          [before],
        );

      await new FileMigrationRunner(db, 'core', CORE_DIR).run();
      await expect(db.query('SELECT 1 FROM whitelist_rules')).rejects.toThrow();
      const rows = await db.query<{ value: string }>(
        "SELECT value FROM system_settings WHERE key = 'auth.registration'",
      );
      expect(rows).toEqual(after === null ? [] : [{ value: after }]);
      expect(await db.query('SELECT email, email_verified, display_name FROM users')).toEqual([
        { email: 'old@example.test', email_verified: true, display_name: null },
      ]);
    } finally {
      await db.disconnect();
      if (pg) await pg.close().catch(() => undefined);
    }
  });
});
