import { authenticator } from 'otplib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { runLocalAdminReset } from '../cli/mode1-local-reset';
import { getSettings } from '../config/settings';
import { defaultRuntimeDeps } from '../runtime';
import { LAST_LOGIN_METHOD_MESSAGE } from '../security/auth-policy';
import { PinGrantStore } from '../security/pin-step-up';
import {
  ADMIN,
  createHarness,
  DB_INPUT,
  getJson,
  postComplete,
  sendJson,
  type Harness,
  type Server,
} from '../test-support/runtime-harness';

// 5부 F5 첫 묶음 (단계 19-①·④): 관리자 PIN은 중요한 동작에만(서버 증표 5분), 보안 탭(비밀번호 로그인·회원가입 허용·
// 2단계 인증 요구), 스스로 가입.

const MEMBER = { email: 'member@example.test', password: 'Member-Pass-2026!' };

let h: Harness;
let s: Server;

beforeEach(async () => {
  h = await createHarness();
  s = await h.start();
});

afterEach(async () => {
  await h.cleanup();
});

interface Session {
  accessToken: string;
  refreshToken: string;
}

async function loginSession(email: string, password: string): Promise<Session & { body: Record<string, unknown> }> {
  const r = await sendJson(s.url, 'POST', '/auth/login', { email, password });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const data = r.body.data as { type: string; tokens: Session };
  expect(data.type).toBe('session');
  return { ...data.tokens, body: r.body.data as Record<string, unknown> };
}

async function install(): Promise<string> {
  const r = await postComplete(s.url, { admin: ADMIN, db: DB_INPUT });
  expect(r.events.some((e) => e.status === 'error')).toBe(false);
  return (await loginSession(ADMIN.email, ADMIN.password)).accessToken;
}

/** 헤더까지 보는 요청 */
async function send(method: string, pathname: string, token: string, body?: unknown, pinToken?: string) {
  const res = await fetch(`${s.url}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(pinToken ? { 'X-Admin-Pin-Token': pinToken } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

async function pinGrant(token: string, pin = ADMIN.pin): Promise<string> {
  const r = await sendJson(s.url, 'POST', '/admin/pin/verify', { pin }, { token });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.data as { token: string }).token;
}

async function createMember(adminToken: string): Promise<string> {
  const created = await sendJson(s.url, 'POST', '/admin/users', { email: MEMBER.email, addToWhitelist: true }, { token: adminToken });
  expect(created.status).toBe(200);
  const { userId, inviteToken } = created.body.data as { userId: string; inviteToken: string };
  expect((await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token: inviteToken, newPassword: MEMBER.password })).status).toBe(200);
  return userId;
}

/** TOTP 등록 (시크릿으로 코드를 만들어 확인까지) */
async function enrollTotp(token: string): Promise<string> {
  const start = await sendJson(s.url, 'POST', '/auth/totp/enroll', {}, { token });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  const secret = (start.body.data as { secret: string }).secret;
  const confirm = await sendJson(s.url, 'POST', '/auth/totp/confirm', { code: authenticator.generate(secret) }, { token });
  expect(confirm.status).toBe(200);
  return secret;
}

describe('관리자 PIN — 들어갈 때는 묻지 않고 중요한 동작에만 (서버 증표 5분)', () => {
  it('관리 화면 조회는 PIN 없이, 중요한 동작은 PIN_REQUIRED → 증표로 통과하고, 증표는 그 세션에만 묶인다', async () => {
    const adminToken = await install();
    const userId = await createMember(adminToken);

    // 관리자 화면 들어가기·조회: PIN 없음
    expect((await getJson(s.url, '/admin/users', adminToken)).status).toBe(200);
    expect((await getJson(s.url, '/admin/security', adminToken)).status).toBe(200);
    const status0 = await getJson(s.url, '/admin/pin/status', adminToken);
    expect(status0.body.data).toMatchObject({ pinSet: true, verified: false, ttlSeconds: 300 });

    // 중요한 동작: PIN 없으면 403 + 화면이 PIN 창을 띄우는 표시
    const noPin = await send('POST', `/admin/users/${userId}/invite`, adminToken, {});
    expect(noPin.status).toBe(403);
    expect(noPin.body).toMatchObject({ code: 'PIN_REQUIRED', pinSet: true });
    expect(noPin.headers.get('x-admin-pin')).toBe('required');

    // 틀린 PIN
    const wrong = await sendJson(s.url, 'POST', '/admin/pin/verify', { pin: '0000' }, { token: adminToken });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toMatchObject({ code: 'PIN_INVALID' });

    // 맞히면 증표 → 5분 동안 같은 세션의 중요한 동작은 다시 묻지 않음
    const grant = await pinGrant(adminToken);
    const ok1 = await send('POST', `/admin/users/${userId}/invite`, adminToken, {}, grant);
    expect(ok1.status).toBe(200);
    expect(Number(ok1.headers.get('x-admin-pin-expires'))).toBeGreaterThan(Date.now());
    expect((await send('POST', `/admin/users/${userId}/invite`, adminToken, {}, grant)).status).toBe(200);
    const status1 = await send('GET', '/admin/pin/status', adminToken, undefined, grant);
    expect(status1.body.data).toMatchObject({ verified: true });

    // 같은 관리자의 다른 로그인(다른 기기)에서는 이 증표를 쓸 수 없다
    const other = await loginSession(ADMIN.email, ADMIN.password);
    expect((await send('POST', `/admin/users/${userId}/invite`, other.accessToken, {}, grant)).status).toBe(403);
    // 가짜 증표
    expect((await send('POST', `/admin/users/${userId}/invite`, adminToken, {}, 'not-a-real-token')).status).toBe(403);

    // 본문 PIN(예전 화면·F4 방식)도 통하고, 그때도 증표를 헤더로 준다
    const viaBody = await send('POST', `/admin/users/${userId}/invite`, other.accessToken, { pin: ADMIN.pin });
    expect(viaBody.status).toBe(200);
    const bodyGrant = viaBody.headers.get('x-admin-pin-token');
    expect(bodyGrant).toBeTruthy();
    expect((await send('POST', `/admin/users/${userId}/invite`, other.accessToken, {}, bodyGrant!)).status).toBe(200);

    // 로그아웃하면 그 세션의 증표도 끝 (다시 로그인한 세션에 옛 증표는 안 통함)
    expect((await sendJson(s.url, 'POST', '/auth/logout', {}, { token: adminToken })).status).toBe(200);
    expect(s.runtime.appServices!.pinGrants.check(grant, (await h.pg.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [ADMIN.email])).rows[0]!.id, 'x')).toBeNull();
    const again = await loginSession(ADMIN.email, ADMIN.password);
    expect((await send('POST', `/admin/users/${userId}/invite`, again.accessToken, {}, grant)).status).toBe(403);

    // PIN을 바꾸면 다른 세션의 증표는 모두 끝나고, 바꾼 세션은 새 증표를 받는다
    const change = await send('POST', '/admin/change-pin', again.accessToken, { currentPin: ADMIN.pin, newPin: '9012' });
    expect(change.status).toBe(200);
    expect((await send('POST', `/admin/users/${userId}/invite`, other.accessToken, {}, bodyGrant!)).status).toBe(403);
    expect((await send('POST', `/admin/users/${userId}/invite`, again.accessToken, {}, change.headers.get('x-admin-pin-token')!)).status).toBe(200);

    // 일반 사용자는 PIN이 맞아도 관리자 동작 불가
    const member = await loginSession(MEMBER.email, MEMBER.password);
    expect((await sendJson(s.url, 'POST', '/admin/pin/verify', { pin: '9012' }, { token: member.accessToken })).status).toBe(403);
  }, 60_000);

  it('로그인 없이 PIN을 맞혀 볼 수 없다 (/auth/pin/verify도 관리자 로그인 필요)', async () => {
    await install();
    expect((await sendJson(s.url, 'POST', '/auth/pin/verify', { pin: ADMIN.pin })).status).toBe(401);
  }, 30_000);

  it('PIN이 필요한 동작 목록: 복구 토큰·권한·삭제·관리자 만들기·초기화·보안 탭·터널·연동 키·백업 받기', async () => {
    const adminToken = await install();
    const userId = await createMember(adminToken);
    s.runtime.appServices!.integrations.register({ id: 'keyed', name: '시험용 키 API', description: '시험', usedBy: '시험', keyMode: 'required' });
    const cases: [string, string, unknown][] = [
      ['POST', '/auth/password/recovery/issue', { userId }],
      ['POST', `/admin/users/${userId}/invite`, undefined], // 본문 없이도 (웹은 본문 없이 보냄)
      ['PATCH', `/admin/users/${userId}`, { isAdmin: true }],
      ['DELETE', `/admin/users/${userId}`, undefined],
      ['POST', '/admin/users', { email: 'new-admin@example.test', isAdmin: true }],
      ['POST', '/admin/partial-reset', undefined],
      ['POST', '/admin/factory-reset', {}],
      ['PUT', '/admin/security', { registration: 'open' }],
      ['PUT', '/admin/tunnel/config', { mode: 'named', token: 'fake-tunnel-token' }],
      ['POST', '/admin/tunnel/start', {}],
      ['PUT', '/admin/integrations/keyed/key', { key: 'fake-key-123' }],
      ['DELETE', '/admin/integrations/keyed/key', undefined],
      ['GET', '/admin/backups/fieldstack-backup-20261222-000000-abcd.tar.gz/download', undefined],
    ];
    for (const [method, pathname, body] of cases) {
      const r = await send(method, pathname, adminToken, body);
      // 백업 받기는 없는 파일이면 404가 먼저 (PIN을 묻기 전에)
      if (pathname.endsWith('/download')) {
        expect(r.status, `${method} ${pathname}`).toBe(404);
        continue;
      }
      expect(r.status, `${method} ${pathname} ${JSON.stringify(r.body)}`).toBe(403);
      expect(r.body['code'], `${method} ${pathname}`).toBe('PIN_REQUIRED');
    }
    // PIN 없이 되는 것: 켜기·끄기, 일반 사용자 만들기, 터널 멈추기, 조회
    expect((await send('PATCH', `/admin/users/${userId}`, adminToken, { isActive: false })).status).toBe(200);
    expect((await send('POST', '/admin/users', adminToken, { email: 'plain@example.test' })).status).toBe(200);
    expect((await send('GET', '/admin/audit', adminToken)).status).toBe(200);
    // 아무것도 바뀌지 않았다 (초기화 없음)
    expect(s.runtime.currentMode).toBe('ready');
  }, 60_000);

  it('증표는 5분 뒤에 끝난다 (가짜 시계)', () => {
    let now = 1_000_000;
    const store = new PinGrantStore(() => now);
    const { token, expiresAt } = store.issue('u1', 's1');
    expect(expiresAt).toBe(now + 5 * 60_000);
    expect(store.check(token, 'u1', 's1')).not.toBeNull();
    expect(store.check(token, 'u2', 's1')).toBeNull();
    expect(store.check(token, 'u1', 's2')).toBeNull();
    now += 5 * 60_000 - 1;
    expect(store.check(token, 'u1', 's1')).not.toBeNull();
    now += 1;
    expect(store.check(token, 'u1', 's1')).toBeNull();
    // 세션당 하나, 사용자·전체 지우기
    const a = store.issue('u1', 's1');
    const b = store.issue('u1', 's1');
    expect(store.check(a.token, 'u1', 's1')).toBeNull();
    expect(store.check(b.token, 'u1', 's1')).not.toBeNull();
    store.issue('u2', 's9');
    store.revokeUser('u1');
    expect(store.size).toBe(1);
    store.revokeAll();
    expect(store.size).toBe(0);
  });

  it('PIN이 지워져 있으면(서버 셸 재설정 뒤) 관리자가 새로 정한다 — 있으면 409', async () => {
    const adminToken = await install();
    await s.runtime.appServices!.adminPin.clearPin();
    const need = await send('POST', '/admin/partial-reset', adminToken, {});
    expect(need.status).toBe(403);
    expect(need.body).toMatchObject({ code: 'PIN_REQUIRED', pinSet: false });
    expect(need.headers.get('x-admin-pin-set')).toBe('false');
    expect((await getJson(s.url, '/admin/pin/status', adminToken)).body.data).toMatchObject({ pinSet: false });
    expect((await sendJson(s.url, 'POST', '/admin/pin/setup', { newPin: '1234' }, { token: adminToken })).status).toBe(400); // 쉬운 PIN
    const setup = await sendJson(s.url, 'POST', '/admin/pin/setup', { newPin: '5917' }, { token: adminToken });
    expect(setup.status).toBe(200);
    const grant = (setup.body.data as { token: string }).token;
    expect((await send('POST', '/admin/partial-reset', adminToken, {}, grant)).status).toBe(200);
    expect((await sendJson(s.url, 'POST', '/admin/pin/setup', { newPin: '5918' }, { token: adminToken })).status).toBe(409);
    const audit = await getJson(s.url, '/admin/audit?action=admin.pin.setup', adminToken);
    expect((audit.body.data as { total: number }).total).toBe(1);
  }, 60_000);
});

describe('보안 탭 — 로그인 방법·회원가입 허용·2단계 인증 요구', () => {
  it('기본값, 마지막 로그인 방법은 끌 수 없음(오너 문구), 2단계 인증 요구는 내 TOTP가 있어야 켬, 바꾸면 감사 로그', async () => {
    const adminToken = await install();
    const sec = await getJson(s.url, '/admin/security', adminToken);
    expect(sec.body.data).toMatchObject({
      policy: { passwordLogin: true, registration: 'off', requireMfa: false },
      methods: [
        { id: 'password', enabled: true, usable: true },
        { id: 'passkey', enabled: false, usable: false },
      ],
      emailVerificationAvailable: false,
      selfTotpEnabled: false,
    });
    const grant = await pinGrant(adminToken);

    const last = await send('PUT', '/admin/security', adminToken, { passwordLogin: false }, grant);
    expect(last.status).toBe(400);
    expect(last.body).toMatchObject({ code: 'LAST_LOGIN_METHOD', error: LAST_LOGIN_METHOD_MESSAGE });
    expect(typeof last.body['errorEn']).toBe('string');

    const mfa = await send('PUT', '/admin/security', adminToken, { requireMfa: true }, grant);
    expect(mfa.status).toBe(400);
    expect(mfa.body).toMatchObject({ code: 'MFA_SELF_REQUIRED' });

    expect((await send('PUT', '/admin/security', adminToken, { registration: 'nope' }, grant)).status).toBe(400);
    const saved = await send('PUT', '/admin/security', adminToken, { registration: 'whitelist' }, grant);
    expect(saved.status).toBe(200);
    expect(saved.body['data']).toMatchObject({ policy: { registration: 'whitelist' } });
    // 로그인 화면이 보는 값 (로그인 전)
    const methods = await getJson(s.url, '/auth/methods');
    expect(methods.body.data).toMatchObject({ passwordLogin: true, passkeyLogin: false, registration: 'whitelist', emailVerification: false });

    const audit = await getJson(s.url, '/admin/audit?action=admin.security.update', adminToken);
    const items = (audit.body.data as { items: { detail: string }[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0]!.detail).toBe('회원가입 끔(초대 링크만) → 화이트리스트만');
  }, 60_000);

  it('2단계 인증 요구: 켠 뒤 TOTP가 없는 사용자는 등록·로그아웃만, 등록하면 바로 풀린다', async () => {
    const adminToken = await install();
    await createMember(adminToken);
    const member0 = await loginSession(MEMBER.email, MEMBER.password);
    expect(member0.body['mfaSetupRequired']).toBe(false);

    // 관리자 본인 TOTP 등록 → 켤 수 있음
    await enrollTotp(adminToken);
    const on = await send('PUT', '/admin/security', adminToken, { requireMfa: true, pin: ADMIN.pin });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    // 이미 등록한 TOTP는 다시 시작할 수 없다 (토큰만 가진 사람이 2단계 인증을 끄지 못하게)
    expect((await sendJson(s.url, 'POST', '/auth/totp/enroll', {}, { token: adminToken })).status).toBe(409);

    // 이미 로그인해 있던 사용자도 다음 요청부터 막힘
    const blocked = await getJson(s.url, '/core/modules', member0.accessToken);
    expect(blocked.status).toBe(403);
    expect(blocked.body).toMatchObject({ code: 'MFA_SETUP_REQUIRED' });
    // 웹 apiFetch는 이 헤더를 보고 등록 화면으로 보낸다
    const raw = await fetch(`${s.url}/core/modules`, { headers: { Authorization: `Bearer ${member0.accessToken}` } });
    expect(raw.status).toBe(403);
    expect(raw.headers.get('x-mfa-setup')).toBe('required');
    const member = await loginSession(MEMBER.email, MEMBER.password);
    expect(member.body['mfaSetupRequired']).toBe(true);
    expect((await getJson(s.url, '/auth/me', member.accessToken)).body.data).toMatchObject({ mfaSetupRequired: true, totpEnabled: false });
    expect((await getJson(s.url, '/core/users/me/settings', member.accessToken)).status).toBe(200);
    expect((await sendJson(s.url, 'POST', '/auth/password/change', { currentPassword: MEMBER.password, newPassword: 'Another-Pass-2026!' }, { token: member.accessToken })).status).toBe(403);

    await enrollTotp(member.accessToken);
    expect((await getJson(s.url, '/core/modules', member.accessToken)).status).toBe(200);
    expect((await getJson(s.url, '/auth/me', member.accessToken)).body.data).toMatchObject({ mfaSetupRequired: false, totpEnabled: true });

    // 관리자 TOTP 로그인은 관리자 표시를 함께 준다 (예전에는 화면이 관리자를 일반 사용자로 봤음)
    const step1 = await sendJson(s.url, 'POST', '/auth/login', { email: ADMIN.email, password: ADMIN.password });
    expect((step1.body.data as { type: string }).type).toBe('totp_required');
  }, 60_000);
});

describe('회원가입 (스스로 가입)', () => {
  const NEWBIE = { email: 'Newbie@Example.test', password: 'Newbie-Pass-2026!' };

  it('끔이면 거절, 화이트리스트 모드는 규칙에 맞는 이메일만, 누구나 모드, 중복·약한 비밀번호 거절, 감사 로그', async () => {
    const adminToken = await install();
    expect((await sendJson(s.url, 'POST', '/auth/register', NEWBIE)).body).toMatchObject({ code: 'REGISTRATION_DISABLED' });

    const grant = await pinGrant(adminToken);
    expect((await send('PUT', '/admin/security', adminToken, { registration: 'whitelist' }, grant)).status).toBe(200);
    // 설치가 관리자 이메일만 화이트리스트에 넣었으므로 거절
    const notAllowed = await sendJson(s.url, 'POST', '/auth/register', NEWBIE);
    expect(notAllowed.status).toBe(403);
    expect(notAllowed.body).toMatchObject({ code: 'REGISTRATION_NOT_ALLOWED' });
    // 도메인 규칙을 넣으면 가입
    expect((await sendJson(s.url, 'POST', '/admin/whitelist', { type: 'domain', value: 'example.test' }, { token: adminToken })).status).toBe(200);
    const weak = await sendJson(s.url, 'POST', '/auth/register', { email: NEWBIE.email, password: 'short' });
    expect(weak.status).toBe(400);
    const ok = await sendJson(s.url, 'POST', '/auth/register', NEWBIE);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({ email: 'newbie@example.test', emailVerified: false });
    const row = (await h.pg.query<{ is_admin: boolean; is_active: boolean; email_verified: boolean; is_temp_password: boolean }>(
      'SELECT is_admin, is_active, email_verified, is_temp_password FROM users WHERE email = $1',
      ['newbie@example.test'],
    )).rows[0];
    expect(row).toEqual({ is_admin: false, is_active: true, email_verified: false, is_temp_password: false });
    // 대소문자만 다른 중복
    const dup = await sendJson(s.url, 'POST', '/auth/register', { ...NEWBIE, email: 'NEWBIE@example.test' });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ code: 'EMAIL_TAKEN' });
    // 가입한 계정으로 로그인 (일반 사용자)
    const session = await sendJson(s.url, 'POST', '/auth/login', { email: 'newbie@example.test', password: NEWBIE.password });
    expect(session.body.data).toMatchObject({ type: 'session', isAdmin: false });
    // 관리 화면 목록에 "확인 안 됨"
    const users = (await getJson(s.url, '/admin/users', adminToken)).body.data as { users: { email: string; emailVerified: boolean }[] };
    expect(users.users.find((u) => u.email === 'newbie@example.test')?.emailVerified).toBe(false);
    expect(users.users.find((u) => u.email === ADMIN.email)?.emailVerified).toBe(true);

    // 누구나: 켜진 화이트리스트 규칙이 있으면 로그인할 수 없는 이메일은 만들지 않음 → 규칙을 끄면 누구나
    expect((await send('PUT', '/admin/security', adminToken, { registration: 'open' }, grant)).status).toBe(200);
    expect((await sendJson(s.url, 'POST', '/auth/register', { email: 'someone@other.test', password: NEWBIE.password })).status).toBe(403);
    await h.pg.query('UPDATE whitelist_rules SET enabled = FALSE');
    expect((await sendJson(s.url, 'POST', '/auth/register', { email: 'someone@other.test', password: NEWBIE.password })).status).toBe(201);

    const audit = await getJson(s.url, '/admin/audit?action=auth.register&pageSize=50', adminToken);
    const items = (audit.body.data as { items: { result: string; actorEmail: string; detail: string }[] }).items;
    expect(items.map((i) => i.result)).toEqual(['success', 'failure', 'failure', 'success', 'failure']);
    expect(items[3]).toMatchObject({ actorEmail: 'newbie@example.test', detail: '화이트리스트만 — 메일 확인 없이 가입 (이메일 확인 안 됨)' });
    const dump = JSON.stringify((await h.pg.query('SELECT * FROM audit_log')).rows);
    expect(dump).not.toContain(NEWBIE.password);
  }, 60_000);

  it('가입도 시도 제한을 받는다 (거절 5번이면 잠김)', async () => {
    const adminToken = await install();
    expect((await send('PUT', '/admin/security', adminToken, { registration: 'whitelist', pin: ADMIN.pin })).status).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await sendJson(s.url, 'POST', '/auth/register', { email: `x${i}@nope.test`, password: NEWBIE.password })).status);
    }
    expect(statuses).toEqual([403, 403, 403, 403, 429, 429]);
  }, 60_000);
});

const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

type RealDb = 'sqlite' | 'postgres';

describe('SQLite·실제 PostgreSQL에서도 같은 흐름 (F5)', () => {
  it.each<RealDb>(['sqlite', 'postgres'])(
    '%s: 보안 탭 저장·가입(확인 안 됨)·사용자 목록의 2단계 인증 표시·2단계 인증 요구·PIN 증표·서버 셸 재설정',
    async (kind) => {
      if (kind === 'postgres' && !TEST_POSTGRES_URL) return; // TEST_POSTGRES_URL 이 있을 때만 (실제 서버)
      const core = await import('@fieldstack/core');
      // 실제 PostgreSQL: 시험마다 새 DB 를 만들고 끝나면 지운다 (주어진 DB 의 기존 표는 건드리지 않음)
      let pgAdmin: InstanceType<typeof core.PostgresProvider> | null = null;
      let pgName = '';
      let pgUrl = '';
      if (kind === 'postgres') {
        pgAdmin = new core.PostgresProvider({ connectionString: TEST_POSTGRES_URL ?? '' });
        await pgAdmin.connect();
        pgName = `fs_f5_${Date.now().toString(36)}`;
        await pgAdmin.query(`CREATE DATABASE ${pgName}`);
        const u = new URL(TEST_POSTGRES_URL ?? '');
        u.pathname = `/${pgName}`;
        pgUrl = u.toString();
      }
      try {
        await h.cleanup();
        h = await createHarness();
        const real = defaultRuntimeDeps();
        const connect = async (): Promise<DbProvider> => {
          const db: DbProvider =
            kind === 'sqlite'
              ? new core.SqliteProvider({ connectionString: getSettings().sqlitePath.value })
              : new core.PostgresProvider({ connectionString: pgUrl });
          await db.connect();
          return db;
        };
        s = await h.start({
          openSetupDb: kind === 'sqlite' ? real.openSetupDb : connect,
          connectDb: connect,
          releaseDb: async (db: DbProvider) => db.disconnect(),
        });
        const dbInput =
          kind === 'sqlite'
            ? { provider: 'sqlite' as const, sqlitePath: 'db/fieldstack.db' }
            : { provider: 'postgres' as const, url: pgUrl };
        const r = await postComplete(s.url, { admin: ADMIN, db: dbInput });
        expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
        const adminToken = (await loginSession(ADMIN.email, ADMIN.password)).accessToken;

        const grant = await pinGrant(adminToken);
        expect((await send('PUT', '/admin/security', adminToken, { registration: 'open' }, grant)).status).toBe(200);
        await s.runtime.appServices!.db.query('UPDATE whitelist_rules SET enabled = FALSE');
        const reg = await sendJson(s.url, 'POST', '/auth/register', { email: 'lite@example.test', password: 'Lite-Pass-2026!x' });
        expect(reg.status, JSON.stringify(reg.body)).toBe(201);
        expect((await sendJson(s.url, 'POST', '/auth/register', { email: 'LITE@example.test', password: 'Lite-Pass-2026!x' })).status).toBe(409);

        await enrollTotp(adminToken);
        const users = (await getJson(s.url, '/admin/users', adminToken)).body.data as {
          users: { email: string; emailVerified: boolean; totpEnabled: boolean; isAdmin: boolean }[];
        };
        expect(users.users.map((u) => [u.email, u.emailVerified, u.totpEnabled, u.isAdmin])).toEqual([
          [ADMIN.email, true, true, true],
          ['lite@example.test', false, false, false],
        ]);
        expect((await send('PUT', '/admin/security', adminToken, { requireMfa: true }, grant)).status).toBe(200);
        expect((await getJson(s.url, '/admin/security', adminToken)).body.data).toMatchObject({
          policy: { passwordLogin: true, registration: 'open', requireMfa: true },
        });
        const lite = await loginSession('lite@example.test', 'Lite-Pass-2026!x');
        expect(lite.body['mfaSetupRequired']).toBe(true);
        expect((await getJson(s.url, '/core/modules', lite.accessToken)).status).toBe(403);

        // 서버 셸 재설정 (Mode 1): 세션을 끊고, 복구 토큰을 주고, PIN을 지우고, 감사 로그를 남긴다
        const reset = await runLocalAdminReset(s.runtime.appServices!.db, { clearPin: true });
        expect(reset).toMatchObject({ email: ADMIN.email, pinCleared: true, auditRecorded: true });
        expect(reset.revokedSessions).toBeGreaterThan(0);
        expect((await getJson(s.url, '/admin/users', adminToken)).status).toBe(401);
        const audit = await s.runtime.appServices!.db.query<{ action: string }>(
          "SELECT action FROM audit_log WHERE action = 'account.reset.local'",
        );
        expect(audit).toHaveLength(1);
        if (kind === 'postgres') {
          const v = await s.runtime.appServices!.db.query<{ v: string }>("SELECT current_setting('server_version') AS v");
          console.log(`[auth-f5] 실제 PostgreSQL ${v[0]?.v ?? '?'} 에서 통과`);
        }
      } finally {
        if (pgAdmin) {
          await h.cleanup();
          h = await createHarness();
          s = await h.start();
          await pgAdmin.query(`DROP DATABASE IF EXISTS ${pgName} WITH (FORCE)`);
          await pgAdmin.disconnect();
        }
      }
    },
    60_000,
  );
});
