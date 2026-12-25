import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ADMIN,
  createHarness,
  DB_INPUT,
  getJson,
  login,
  postComplete,
  sendJson,
  type Harness,
  type Server,
} from '../test-support/runtime-harness';

// 비밀번호 규칙 (오너 결정 2026-12-26, 볼트 결정 #6): 12~128자, 대·소문자·숫자·특수문자, 같은 글자 반복·흔한 비밀번호 거부.
// 규칙은 core validatePassword 한 곳 — 서버는 비밀번호를 정하는 모든 경로에서 검사한다.

const USER_EMAIL = 'member@example.test';
const GOOD = 'Member-Pass-2026!';
const GOOD2 = 'Changed-Pass-2026!';

let h: Harness;
let s: Server;

beforeEach(async () => {
  h = await createHarness();
  s = await h.start();
});

afterEach(async () => {
  await h.cleanup();
});

type Weak = { code?: string; problems?: string[]; error?: string };

function expectWeak(r: { status: number; body: Record<string, unknown> }, ...problems: string[]): void {
  expect(r.status, JSON.stringify(r.body)).toBe(400);
  const body = r.body as Weak;
  expect(body.code).toBe('WEAK_PASSWORD');
  for (const p of problems) expect(body.problems).toContain(p);
  expect(body.error).toContain('비밀번호 규칙에 맞지 않습니다');
}

async function install(): Promise<string> {
  const r = await postComplete(s.url, { admin: ADMIN, db: DB_INPUT });
  expect(r.events.some((e) => e.status === 'error')).toBe(false);
  return (await login(s.url, ADMIN.email, ADMIN.password))!;
}

async function createInvite(adminToken: string): Promise<{ userId: string; inviteToken: string }> {
  const created = await sendJson(s.url, 'POST', '/admin/users', { email: USER_EMAIL, addToWhitelist: true }, { token: adminToken });
  expect(created.status).toBe(200);
  return created.body.data as { userId: string; inviteToken: string };
}

describe('비밀번호 규칙 — 서버 경로마다', () => {
  it('설치 마법사 관리자 만들기: 짧은·흔한·약한 비밀번호는 거절하고 아무것도 만들지 않는다', async () => {
    const short = await postComplete(s.url, { admin: { ...ADMIN, password: 'Short-1a' }, db: DB_INPUT });
    expect(short.json).toMatchObject({ code: 'WEAK_PASSWORD' });
    expect((short.json as Weak).problems).toEqual(['tooShort']);
    expect(short.status).toBe(400);

    const common = await postComplete(s.url, { admin: { ...ADMIN, password: 'Password123!' }, db: DB_INPUT });
    expect(common.status).toBe(400);
    expect((common.json as Weak).problems).toEqual(['common']);

    // 예전 화면 규칙(8자 이상)만 맞춘 비밀번호
    const old = await postComplete(s.url, { admin: { ...ADMIN, password: 'fake-password-1' }, db: DB_INPUT });
    expect(old.status).toBe(400);
    expect((old.json as Weak).problems).toEqual(['noUpper']);

    expect(s.runtime.currentMode).toBe('setup');
    // 규칙에 맞으면 설치된다
    await install();
    expect(s.runtime.currentMode).toBe('ready');
  }, 60_000);

  it('초대로 가입·복구 토큰으로 새 비밀번호: 거절해도 토큰은 쓰이지 않아 다시 쓸 수 있다', async () => {
    const adminToken = await install();
    const { userId, inviteToken } = await createInvite(adminToken);
    const confirm = (token: string, newPassword: string) =>
      sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token, newPassword });

    expectWeak(await confirm(inviteToken, 'short'), 'tooShort', 'noUpper', 'noDigit', 'noSpecial');
    expectWeak(await confirm(inviteToken, 'aaaaaaaaaaaa'), 'repetitive');
    expectWeak(await confirm(inviteToken, 'Qwerty@12345'), 'common');
    expectWeak(await confirm(inviteToken, 'Aa1!' + 'x'.repeat(125)), 'tooLong'); // 129자
    expect((await confirm(inviteToken, GOOD)).status).toBe(200); // 같은 초대 토큰이 아직 살아 있음
    expect(await login(s.url, USER_EMAIL, GOOD)).not.toBeNull();

    // 복구 토큰도 같은 경로
    const issued = await sendJson(s.url, 'POST', '/auth/password/recovery/issue', { userId, adminPin: ADMIN.pin }, { token: adminToken });
    const recoveryToken = (issued.body.data as { adminToken: string }).adminToken;
    expectWeak(await confirm(recoveryToken, 'Fieldstack12345'), 'noSpecial');
    expect((await confirm(recoveryToken, GOOD2)).status).toBe(200);
    expect(await login(s.url, USER_EMAIL, GOOD2)).not.toBeNull();
  }, 60_000);

  it('비밀번호 변경: 거절하면 바꾸지 않고 지금 비밀번호 시도 횟수도 쓰지 않는다, 128자는 통과', async () => {
    const adminToken = await install();
    const { inviteToken } = await createInvite(adminToken);
    expect((await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token: inviteToken, newPassword: GOOD })).status).toBe(200);
    const token = (await login(s.url, USER_EMAIL, GOOD))!;
    const change = (currentPassword: string, newPassword: string) =>
      sendJson(s.url, 'POST', '/auth/password/change', { currentPassword, newPassword, logoutOtherSessions: false }, { token });

    // 지금 비밀번호가 틀려도 규칙 위반이 먼저 (시도 제한에 세지 않음)
    for (let i = 0; i < 6; i++) expectWeak(await change('wrong-current', 'weak'), 'tooShort');
    expectWeak(await change(GOOD, 'FIELDSTACK@1234'), 'noLower');
    expect(await login(s.url, USER_EMAIL, GOOD)).not.toBeNull(); // 그대로

    const long = 'Aa1!' + 'y'.repeat(124); // 128자
    const ok = await change(GOOD, long);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await login(s.url, USER_EMAIL, long)).not.toBeNull();
  }, 60_000);

  it('이미 있는 계정의 예전 비밀번호는 그대로 로그인된다 (다음에 바꿀 때부터 새 규칙)', async () => {
    const adminToken = await install();
    // 예전 규칙(8자 이상) 때 만든 계정처럼 서비스로 직접 만든다
    await s.runtime.appServices!.userAuth.createUser('legacy@example.test', 'oldpass8', false, false);
    await s.runtime.appServices!.whitelist.addRule({ type: 'email', value: 'legacy@example.test', enabled: true });
    const legacyToken = await login(s.url, 'legacy@example.test', 'oldpass8');
    expect(legacyToken).not.toBeNull();
    expect((await getJson(s.url, '/core/users/me/settings', legacyToken!)).status).toBe(200);
    // 바꿀 때는 새 규칙
    expectWeak(
      await sendJson(s.url, 'POST', '/auth/password/change', { currentPassword: 'oldpass8', newPassword: 'newpass8' }, { token: legacyToken! }),
      'tooShort',
    );
    expect(adminToken).toBeTruthy();
  }, 60_000);
});
