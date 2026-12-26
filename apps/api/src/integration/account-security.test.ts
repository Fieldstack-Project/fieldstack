import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { getSettings } from '../config/settings';
import { defaultRuntimeDeps } from '../runtime';
import { withoutRandomIds } from '../test-support/leak-check';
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

// 5부 F4 (단계 18): 비밀번호 변경·복구 뒤 다른 기기 로그인 끊기 + 감사 로그 실제 기록.

const USER = { email: 'member@example.test', password: 'Member-Pass-2026!' };
const NEW_PW = 'Changed-Pass-2026!';

let h: Harness;
let s: Server;

afterEach(async () => {
  await h.cleanup();
});

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

async function loginFull(email: string, password: string): Promise<Tokens> {
  const r = await sendJson(s.url, 'POST', '/auth/login', { email, password });
  expect(r.status).toBe(200);
  const data = r.body.data as { type: string; tokens: Tokens };
  expect(data.type).toBe('session');
  return data.tokens;
}

/** 로그인이 살아 있는지 (인증이 필요한 아무 API) */
async function alive(token: string): Promise<number> {
  return (await getJson(s.url, '/core/users/me/settings', token)).status;
}

async function refresh(refreshToken: string): Promise<number> {
  return (await sendJson(s.url, 'POST', '/auth/refresh', { refreshToken })).status;
}

async function install(): Promise<string> {
  const r = await postComplete(s.url, { admin: ADMIN, db: DB_INPUT });
  expect(r.events.some((e) => e.status === 'error')).toBe(false);
  expect(s.runtime.currentMode).toBe('ready');
  return (await loginFull(ADMIN.email, ADMIN.password)).accessToken;
}

/** 관리자가 사용자를 만들고, 사용자가 초대 토큰으로 비밀번호를 정한다 */
async function createMember(adminToken: string): Promise<string> {
  // 설치가 관리자 이메일을 화이트리스트에 넣으므로 새 사용자도 넣는다
  const created = await sendJson(s.url, 'POST', '/admin/users', { email: USER.email, addToWhitelist: true }, { token: adminToken });
  expect(created.status).toBe(200);
  const { userId, inviteToken } = created.body.data as { userId: string; inviteToken: string };
  const set = await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token: inviteToken, newPassword: USER.password });
  expect(set.status).toBe(200);
  return userId;
}

type AuditItem = { action: string; result: string; actorEmail: string | null; target: string | null; detail: string | null; ip: string | null };

async function auditList(adminToken: string, query = ''): Promise<{ items: AuditItem[]; total: number }> {
  const r = await getJson(s.url, `/admin/audit${query}`, adminToken);
  expect(r.status).toBe(200);
  return r.body.data as unknown as { items: AuditItem[]; total: number };
}

describe('비밀번호 변경 — 다른 기기에서 로그아웃 (PGlite)', () => {
  beforeEach(async () => {
    h = await createHarness();
    s = await h.start();
  });

  it('지금 비밀번호를 확인하고, 기본(켬)이면 지금 기기만 남기고 다른 기기는 access 토큰까지 바로 막힌다', async () => {
    const adminToken = await install();
    await createMember(adminToken);
    const a = await loginFull(USER.email, USER.password);
    const b = await loginFull(USER.email, USER.password);
    expect(await alive(a.accessToken)).toBe(200);
    expect(await alive(b.accessToken)).toBe(200);

    // 지금 비밀번호가 틀리면 바꾸지 않음 (토큰만 가진 사람이 바꾸지 못하게)
    const wrong = await sendJson(s.url, 'POST', '/auth/password/change', { currentPassword: 'nope', newPassword: NEW_PW }, { token: a.accessToken });
    expect(wrong.status).toBe(403);
    expect(wrong.body).toMatchObject({ code: 'WRONG_PASSWORD' });
    const missing = await sendJson(s.url, 'POST', '/auth/password/change', { newPassword: NEW_PW }, { token: a.accessToken });
    expect(missing.status).toBe(400);
    expect(await alive(b.accessToken)).toBe(200);

    const ok = await sendJson(s.url, 'POST', '/auth/password/change', { currentPassword: USER.password, newPassword: NEW_PW }, { token: a.accessToken });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ changed: true, revokedSessions: 1 });

    expect(await alive(a.accessToken)).toBe(200); // 지금 기기
    expect(await alive(b.accessToken)).toBe(401); // 다른 기기: 15분 기다리지 않고 바로
    expect(await refresh(b.refreshToken)).toBe(401);
    expect(await refresh(a.refreshToken)).toBe(200);
    expect((await sendJson(s.url, 'POST', '/auth/login', USER)).status).toBe(401);
    await loginFull(USER.email, NEW_PW);

    const log = await auditList(adminToken, '?category=account');
    expect(log.items.map((i) => [i.action, i.result])).toEqual([
      ['account.sessions.revoke', 'success'],
      ['account.password.change', 'success'],
      ['account.password.change', 'failure'],
      ['account.recovery.use', 'success'], // 초대 토큰으로 처음 비밀번호를 정한 것
    ]);
    expect(log.items[1]?.detail).toContain('1개 끊음');
    expect(log.items[0]?.actorEmail).toBe(USER.email);
  }, 60_000);

  it('끔으로 고르면 다른 기기 로그인은 그대로', async () => {
    const adminToken = await install();
    await createMember(adminToken);
    const a = await loginFull(USER.email, USER.password);
    const b = await loginFull(USER.email, USER.password);
    const ok = await sendJson(
      s.url,
      'POST',
      '/auth/password/change',
      { currentPassword: USER.password, newPassword: NEW_PW, logoutOtherSessions: false },
      { token: a.accessToken },
    );
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ revokedSessions: 0 });
    expect(await alive(b.accessToken)).toBe(200);
    expect(await refresh(b.refreshToken)).toBe(200);
    const log = await auditList(adminToken, '?action=account.password.change');
    expect(log.items[0]?.detail).toBe('다른 기기 로그아웃 끔');
    expect((await auditList(adminToken, '?action=account.sessions.revoke')).total).toBe(0);
  }, 60_000);

  it('로그아웃하면 그 access 토큰도 바로 막힌다', async () => {
    await install();
    const a = await loginFull(ADMIN.email, ADMIN.password);
    expect((await sendJson(s.url, 'POST', '/auth/logout', {}, { token: a.accessToken })).status).toBe(200);
    expect(await alive(a.accessToken)).toBe(401);
    expect(await refresh(a.refreshToken)).toBe(401);
  }, 60_000);
});

describe('복구 토큰 — 모든 기기에서 로그아웃 (PGlite)', () => {
  beforeEach(async () => {
    h = await createHarness();
    s = await h.start();
  });

  it('기본(켬)이면 그 계정의 모든 세션을 끊고, 끔이면 남긴다. 틀린 토큰도 남긴다', async () => {
    const adminToken = await install();
    const userId = await createMember(adminToken);
    const u1 = await loginFull(USER.email, USER.password);
    const admin2 = await loginFull(ADMIN.email, ADMIN.password);

    const issue = async () => {
      const r = await sendJson(s.url, 'POST', '/auth/password/recovery/issue', { userId, adminPin: ADMIN.pin }, { token: adminToken });
      expect(r.status).toBe(200);
      return (r.body.data as { adminToken: string }).adminToken;
    };

    const token1 = await issue();
    const r1 = await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token: token1, newPassword: NEW_PW });
    expect(r1.status).toBe(200);
    expect(r1.body.data).toMatchObject({ reset: true, revokedSessions: 1 });
    expect(await alive(u1.accessToken)).toBe(401);
    expect(await refresh(u1.refreshToken)).toBe(401);
    expect(await alive(admin2.accessToken)).toBe(200); // 다른 계정은 그대로

    const u2 = await loginFull(USER.email, NEW_PW);
    const token2 = await issue();
    const r2 = await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token: token2, newPassword: USER.password, logoutAllSessions: false });
    expect(r2.body.data).toMatchObject({ revokedSessions: 0 });
    expect(await alive(u2.accessToken)).toBe(200);

    // 이미 쓴 토큰·없는 토큰
    expect((await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token: token2, newPassword: NEW_PW })).status).toBe(400);
    expect((await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token: 'not-a-token', newPassword: NEW_PW })).status).toBe(400);

    const log = await auditList(adminToken, '?category=account');
    const uses = log.items.filter((i) => i.action === 'account.recovery.use').map((i) => [i.result, i.detail]);
    expect(uses).toEqual([
      ['failure', '없는 토큰'],
      ['failure', '이미 쓴 토큰'],
      ['success', '모든 기기 로그아웃 끔'],
      ['success', '모든 기기 로그아웃 켬 (1개 끊음)'],
      ['success', '모든 기기 로그아웃 켬 (0개 끊음)'], // 초대 토큰 (아직 로그인한 적 없음)
    ]);
    expect(log.items.filter((i) => i.action === 'account.recovery.issue')).toHaveLength(2);
    expect(log.items.find((i) => i.action === 'account.recovery.issue')?.target).toBe(`user:${userId} ${USER.email}`);
    // 복구 토큰 발급은 PIN 확인도 남긴다
    expect((await auditList(adminToken, '?action=admin.pin.verify')).total).toBe(2);
  }, 60_000);
});

describe('감사 로그 API (PGlite)', () => {
  beforeEach(async () => {
    h = await createHarness();
    s = await h.start();
  });

  it('관리자만 보고, 실제 사건이 최신순으로 남으며, 비밀값은 어느 칸에도 없다', async () => {
    const adminToken = await install();
    const userId = await createMember(adminToken);
    const memberToken = (await loginFull(USER.email, USER.password)).accessToken;

    expect((await getJson(s.url, '/admin/audit')).status).toBe(401);
    expect((await getJson(s.url, '/admin/audit', memberToken)).status).toBe(403);
    expect((await getJson(s.url, '/admin/audit/actions', memberToken)).status).toBe(403);

    // 여러 사건
    expect((await sendJson(s.url, 'POST', '/auth/login', { email: ADMIN.email, password: 'wrong-password' })).status).toBe(401);
    expect((await sendJson(s.url, 'POST', '/auth/login', { email: 'ghost@example.test', password: 'wrong-password' })).status).toBe(401);
    expect((await sendJson(s.url, 'POST', '/admin/verify-pin', { pin: '0000' }, { token: adminToken })).status).toBe(403);
    expect((await sendJson(s.url, 'POST', '/admin/verify-pin', { pin: ADMIN.pin }, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'PATCH', `/admin/users/${userId}`, { isAdmin: true, pin: ADMIN.pin }, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'PATCH', `/admin/users/${userId}`, { isActive: false }, { token: adminToken })).status).toBe(200);
    // 비활성 관리자를 일반 사용자로 내리기 — 활성 관리자 수에 들지 않으므로 "마지막 관리자" 검사에 걸리지 않아야 한다
    expect((await sendJson(s.url, 'PATCH', `/admin/users/${userId}`, { isAdmin: false, pin: ADMIN.pin }, { token: adminToken })).status).toBe(200);
    const rule = await sendJson(s.url, 'POST', '/admin/whitelist', { type: 'domain', value: 'example.test' }, { token: adminToken });
    const ruleId = (rule.body.data as { rule: { id: string } }).rule.id;
    expect((await sendJson(s.url, 'PATCH', `/admin/whitelist/${ruleId}`, { enabled: false }, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'DELETE', `/admin/whitelist/${ruleId}`, {}, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'POST', '/admin/change-pin', { currentPin: ADMIN.pin, newPin: '9012' }, { token: adminToken })).status).toBe(200);
    s.runtime.appServices!.integrations.register({ id: 'keyed', name: '시험용 키 API', description: '시험', usedBy: '시험', keyMode: 'required' });
    expect((await sendJson(s.url, 'PUT', '/admin/integrations/keyed/key', { key: 'fake-integration-key-123', pin: '9012' }, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'DELETE', '/admin/integrations/keyed/key', { pin: '9012' }, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'PATCH', '/core/share/settings', { enabled: true }, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'PUT', '/admin/tunnel/config', { mode: 'named', token: 'fake-tunnel-token-xyz', pin: '9012' }, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'DELETE', `/admin/users/${userId}`, { pin: '9012' }, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'POST', '/admin/partial-reset', { pin: '9012' }, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'POST', '/auth/logout', {}, { token: memberToken })).status).toBe(401); // 지운 사용자는 바로 막힘

    const all = await auditList(adminToken, '?pageSize=100');
    const actions = all.items.map((i) => i.action);
    for (const a of [
      'auth.login', 'admin.user.create', 'account.recovery.use', 'admin.pin.verify', 'admin.user.role', 'admin.user.active',
      'admin.whitelist.add', 'admin.whitelist.update', 'admin.whitelist.remove', 'admin.pin.change',
      'admin.integration.key_set', 'admin.integration.key_remove', 'admin.share.settings', 'admin.tunnel.config',
      'admin.user.delete', 'admin.reset.partial',
    ]) {
      expect(actions, a).toContain(a);
    }
    // 최신순
    expect(actions[0]).toBe('admin.reset.partial');
    const failures = all.items.filter((i) => i.action === 'auth.login' && i.result === 'failure');
    expect(failures.map((f) => f.actorEmail).sort()).toEqual([ADMIN.email, 'ghost@example.test']);
    expect(failures.every((f) => f.ip === '127.0.0.1')).toBe(true);
    const del = all.items.find((i) => i.action === 'admin.user.delete');
    expect(del).toMatchObject({ actorEmail: ADMIN.email, target: `user:${userId} ${USER.email}` });
    expect(all.items.find((i) => i.action === 'admin.tunnel.config')?.detail).toBe('방식 named, 토큰 바꿈');

    // 거르기·페이지
    const page2 = await auditList(adminToken, '?pageSize=3&page=2');
    expect(page2.items.map((i) => i.action)).toEqual(actions.slice(3, 6));
    expect((await auditList(adminToken, `?actor=${encodeURIComponent('ghost')}`)).total).toBe(1);
    expect((await auditList(adminToken, '?category=pin&result=failure')).total).toBe(1);
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect((await auditList(adminToken, `?from=${encodeURIComponent(future)}`)).total).toBe(0);
    expect((await getJson(s.url, '/admin/audit?action=nope', adminToken)).status).toBe(400);
    expect((await getJson(s.url, '/admin/audit?from=yesterday', adminToken)).status).toBe(400);

    const actionsRes = await getJson(s.url, '/admin/audit/actions', adminToken);
    expect(actionsRes.status).toBe(200);
    expect(actionsRes.body.data).toMatchObject({ retentionDays: 365 });

    // 비밀값: 비밀번호·PIN·연동 키·터널 토큰·리프레시/access 토큰이 어느 칸에도 없다
    const dump = withoutRandomIds(JSON.stringify((await h.pg.query('SELECT * FROM audit_log')).rows));
    for (const secret of [ADMIN.password, USER.password, ADMIN.pin, '9012', '0000', 'wrong-password', 'fake-integration-key-123', 'fake-tunnel-token-xyz', adminToken, memberToken]) {
      expect(dump.includes(secret), `감사 로그에 비밀값이 있음: ${secret.slice(0, 6)}…`).toBe(false);
    }
  }, 60_000);

  it('완전 초기화는 감사 로그 표도 지운다 (다시 설치하면 빈 표)', async () => {
    const adminToken = await install();
    expect((await auditList(adminToken)).total).toBeGreaterThan(0);
    expect((await sendJson(s.url, 'POST', '/admin/factory-reset', { pin: ADMIN.pin }, { token: adminToken })).status).toBe(200);
    for (let i = 0; i < 100 && s.runtime.currentMode !== 'setup'; i++) await new Promise((r) => setTimeout(r, 20));
    const adminToken2 = await install();
    const after = await auditList(adminToken2);
    expect(after.items.map((i) => i.action)).toEqual(['auth.login']);
  }, 60_000);
});

describe('비활성 사용자·토큰 발급 권한·마지막 관리자 (PGlite)', () => {
  beforeEach(async () => {
    h = await createHarness();
    s = await h.start();
  });

  it('비활성으로 바꾸면 그 사용자의 모든 기기 로그인이 바로 끊기고, 다시 로그인도 못 하며, 감사 로그에 남는다', async () => {
    const adminToken = await install();
    const userId = await createMember(adminToken);
    const a = await loginFull(USER.email, USER.password);
    const b = await loginFull(USER.email, USER.password);
    expect(await alive(a.accessToken)).toBe(200);

    expect((await sendJson(s.url, 'PATCH', `/admin/users/${userId}`, { isActive: false }, { token: adminToken })).status).toBe(200);
    expect(await alive(a.accessToken)).toBe(401);
    expect(await alive(b.accessToken)).toBe(401);
    expect(await refresh(a.refreshToken)).toBe(401);
    expect(await refresh(b.refreshToken)).toBe(401);
    expect((await sendJson(s.url, 'POST', '/auth/login', { email: USER.email, password: USER.password })).status).toBe(401);
    expect(await alive(adminToken)).toBe(200); // 관리자 자신은 그대로

    const log = await auditList(adminToken, `?actor=${encodeURIComponent(ADMIN.email)}&category=users`);
    expect(log.items.find((i) => i.action === 'admin.user.active')).toMatchObject({
      target: `user:${userId} ${USER.email}`,
      detail: '끔 (로그인 2개 끊음)',
    });
    const revoke = (await auditList(adminToken, '?action=account.sessions.revoke')).items[0];
    expect(revoke).toMatchObject({ actorEmail: ADMIN.email, target: `user:${userId} ${USER.email}` });
    expect(revoke?.detail).toContain('2개 끊음');

    // 다시 켜면 새로 로그인할 수 있다 (예전 토큰은 끊긴 그대로)
    expect((await sendJson(s.url, 'PATCH', `/admin/users/${userId}`, { isActive: true }, { token: adminToken })).status).toBe(200);
    expect(await alive(a.accessToken)).toBe(401);
    const c = await loginFull(USER.email, USER.password);
    expect(await alive(c.accessToken)).toBe(200);

    // 세션을 지우지 못했더라도(직접 DB에서 끈 경우) 요청마다의 확인이 is_active를 본다
    await h.pg.query('UPDATE users SET is_active = false WHERE id = $1', [userId]);
    expect(await alive(c.accessToken)).toBe(401);
    expect(await refresh(c.refreshToken)).toBe(401);
  }, 60_000);

  it('복구 토큰 발급은 관리자 로그인과 PIN이 둘 다 있어야 하고, 관리 화면의 재발급도 PIN을 받는다', async () => {
    const adminToken = await install();
    const userId = await createMember(adminToken);
    const memberToken = (await loginFull(USER.email, USER.password)).accessToken;
    const issue = (body: unknown, token?: string) =>
      sendJson(s.url, 'POST', '/auth/password/recovery/issue', body, token ? { token } : {});

    // PIN만으로는 안 됨 (로그인 화면 밖에서 PIN만 아는 사람)
    const noLogin = await issue({ userId, adminPin: ADMIN.pin });
    expect(noLogin.status).toBe(401);
    expect(JSON.stringify(noLogin.body)).not.toContain('adminToken');
    // 관리자가 아닌 로그인
    expect((await issue({ userId, adminPin: ADMIN.pin }, memberToken)).status).toBe(403);
    // 관리자 로그인 + 틀린 PIN (관리자 PIN 확인은 어디서든 403 PIN_INVALID — 5부 F5 ④에서 하나로 맞춤)
    const wrongPin = await issue({ userId, adminPin: '0000' }, adminToken);
    expect(wrongPin.status).toBe(403);
    expect(wrongPin.body).toMatchObject({ code: 'PIN_INVALID' });
    // 관리자 로그인 + PIN
    const ok = await issue({ userId, adminPin: ADMIN.pin }, adminToken);
    expect(ok.status).toBe(200);
    expect(typeof (ok.body.data as { adminToken: string }).adminToken).toBe('string');

    // 관리 화면 재발급(POST /admin/users/:id/invite): PIN 없음 403 PIN_REQUIRED(화면은 PIN 창), 틀림 403, 맞음 200
    const reissue = (body: unknown) => sendJson(s.url, 'POST', `/admin/users/${userId}/invite`, body, { token: adminToken });
    const none = await reissue({});
    expect(none.status).toBe(403);
    expect(none.body).toMatchObject({ code: 'PIN_REQUIRED' });
    expect((await reissue({ pin: '0000' })).status).toBe(403);
    const r = await reissue({ pin: ADMIN.pin });
    expect(r.status).toBe(200);
    expect(typeof (r.body.data as { inviteToken: string }).inviteToken).toBe('string');
    expect((await sendJson(s.url, 'POST', `/admin/users/${userId}/invite`, { pin: ADMIN.pin }, { token: memberToken })).status).toBe(403);

    const pins = await auditList(adminToken, '?action=admin.pin.verify');
    expect(pins.items.map((i) => i.result)).toEqual(['success', 'failure', 'success', 'failure']);
    expect((await auditList(adminToken, '?action=account.recovery.issue')).total).toBe(1);
    expect((await auditList(adminToken, '?action=admin.user.invite')).total).toBe(1);
  }, 60_000);

  it('비활성 관리자는 일반 사용자로 내리거나 지울 수 있다 (마지막 활성 관리자 검사에 들지 않음)', async () => {
    const adminToken = await install();
    const userId = await createMember(adminToken);
    const patch = (body: unknown) => sendJson(s.url, 'PATCH', `/admin/users/${userId}`, body, { token: adminToken });

    expect((await patch({ isAdmin: true, pin: ADMIN.pin })).status).toBe(200);
    expect((await patch({ isActive: false })).status).toBe(200);
    // 활성 관리자는 요청한 관리자 1명뿐이지만, 대상은 비활성이라 수가 줄지 않는다
    const demote = await patch({ isAdmin: false, pin: ADMIN.pin });
    expect(demote.status, JSON.stringify(demote.body)).toBe(200);
    expect((await patch({ isAdmin: true, pin: ADMIN.pin })).status).toBe(200);
    const del = await sendJson(s.url, 'DELETE', `/admin/users/${userId}`, { pin: ADMIN.pin }, { token: adminToken });
    expect(del.status, JSON.stringify(del.body)).toBe(200);

    // 자기 자신은 여전히 내리거나 끌 수 없다
    const me = (await h.pg.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [ADMIN.email])).rows[0]!.id;
    expect((await sendJson(s.url, 'PATCH', `/admin/users/${me}`, { isAdmin: false }, { token: adminToken })).status).toBe(400);
    expect((await sendJson(s.url, 'PATCH', `/admin/users/${me}`, { isActive: false }, { token: adminToken })).status).toBe(400);
  }, 60_000);
});

describe('SQLite에서도 같은 흐름', () => {
  it('비밀번호 변경(다른 기기 끊기)·복구·감사 로그', async () => {
    h = await createHarness();
    const real = defaultRuntimeDeps();
    s = await h.start({
      openSetupDb: real.openSetupDb,
      connectDb: async (): Promise<DbProvider> => {
        const { SqliteProvider } = await import('@fieldstack/core');
        const db = new SqliteProvider({ connectionString: getSettings().sqlitePath.value });
        await db.connect();
        return db;
      },
      releaseDb: async (db: DbProvider) => db.disconnect(),
    });
    const r = await postComplete(s.url, { admin: ADMIN, db: { provider: 'sqlite', sqlitePath: 'db/fieldstack.db' } });
    expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
    const adminToken = (await loginFull(ADMIN.email, ADMIN.password)).accessToken;
    const userId = await createMember(adminToken);
    const a = await loginFull(USER.email, USER.password);
    const b = await loginFull(USER.email, USER.password);
    const ok = await sendJson(s.url, 'POST', '/auth/password/change', { currentPassword: USER.password, newPassword: NEW_PW }, { token: a.accessToken });
    expect(ok.body.data).toMatchObject({ revokedSessions: 1 });
    expect(await alive(a.accessToken)).toBe(200);
    expect(await alive(b.accessToken)).toBe(401);

    const issued = await sendJson(s.url, 'POST', '/auth/password/recovery/issue', { userId, adminPin: ADMIN.pin }, { token: adminToken });
    const token = (issued.body.data as { adminToken: string }).adminToken;
    expect((await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token, newPassword: USER.password })).status).toBe(200);
    expect(await alive(a.accessToken)).toBe(401);

    const log = await auditList(adminToken, '?category=account&pageSize=10');
    expect(log.items.map((i) => i.action)).toEqual([
      'account.sessions.revoke',
      'account.recovery.use',
      'account.recovery.issue',
      'account.sessions.revoke',
      'account.password.change',
      'account.recovery.use',
    ]);
    expect((await auditList(adminToken, `?actor=${encodeURIComponent('MEMBER@')}`)).total).toBeGreaterThan(0);
  }, 60_000);
});
