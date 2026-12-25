import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LocalResetError, runLocalAdminReset } from '../cli/mode1-local-reset';
import { isInstalled, runResetAdminCommand } from '../cli/reset-admin-command';
import { parseArgs } from '../cli/fieldstack';
import { getSettings } from '../config/settings';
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

// 5부 F5 (단계 19): 서버 셸에서 관리자 재설정 (Mode 1, 볼트 technical/04-authentication.md 4절)

const NEW_PW = 'Recovered-Pass-2026!';

let h: Harness;
let s: Server;

beforeEach(async () => {
  h = await createHarness();
  s = await h.start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await h.cleanup();
});

async function install(): Promise<string> {
  const r = await postComplete(s.url, { admin: ADMIN, db: DB_INPUT });
  expect(r.events.some((e) => e.status === 'error')).toBe(false);
  return (await login(s.url, ADMIN.email, ADMIN.password))!;
}

describe('fieldstack reset-admin', () => {
  it('인자 읽기', () => {
    expect(parseArgs(['reset-admin', '--clear-pin', '--email', 'a@b.c', '--from', '../old'])).toMatchObject({
      command: 'reset-admin',
      clearPin: true,
      email: 'a@b.c',
      from: '../old',
    });
    expect(() => parseArgs(['reset-admin', '--email'])).toThrow();
  });

  it('관리자 한 명이면 그 사람: 토큰으로 비밀번호를 새로 정하고, 로그인은 모두 끊기고, PIN은 지워 새로 정하며, 감사 로그에 남는다', async () => {
    const adminToken = await install();
    const db = s.runtime.appServices!.db;
    expect(await s.runtime.appServices!.adminPin.hasPin()).toBe(true);

    const r = await runLocalAdminReset(db, { clearPin: true });
    expect(r).toMatchObject({ email: ADMIN.email, isAdmin: true, revokedSessions: 1, pinCleared: true, reactivated: false, auditRecorded: true, expiresInMinutes: 30 });
    expect(r.token).toMatch(/^[0-9a-f]{64}$/);
    // 로그인은 바로 끊김
    expect((await getJson(s.url, '/admin/users', adminToken)).status).toBe(401);
    // 지금 비밀번호는 토큰을 쓸 때까지 그대로 (명령만 치고 끝내도 잠기지 않게)
    expect(await login(s.url, ADMIN.email, ADMIN.password)).toBeTruthy();
    // DB에는 토큰 해시만
    const dump = JSON.stringify((await h.pg.query('SELECT * FROM password_recovery_tokens')).rows);
    expect(dump).not.toContain(r.token);

    expect((await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token: r.token, newPassword: NEW_PW })).status).toBe(200);
    const token = (await login(s.url, ADMIN.email, NEW_PW))!;
    expect(token).toBeTruthy();
    // PIN이 없으니 중요한 동작은 "새 PIN 정하기"
    const need = await sendJson(s.url, 'POST', '/admin/partial-reset', {}, { token });
    expect(need.body).toMatchObject({ code: 'PIN_REQUIRED', pinSet: false });
    expect((await sendJson(s.url, 'POST', '/admin/pin/setup', { newPin: '5917' }, { token })).status).toBe(200);

    const audit = await getJson(s.url, '/admin/audit?action=account.reset.local', token);
    const items = (audit.body.data as { items: { target: string; ip: string; userAgent: string; detail: string; actorEmail: string | null }[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ ip: '서버 셸 (로컬)', actorEmail: null });
    expect(items[0]!.target).toContain(ADMIN.email);
    expect(items[0]!.userAgent).toContain('OS 사용자');
    expect(items[0]!.detail).toContain('관리자 PIN 지움');
    expect(JSON.stringify(items)).not.toContain(r.token);
  }, 60_000);

  it('--clear-pin 없으면 PIN은 그대로, --email로 다른 계정, 없는 계정·관리자 여럿이면 멈춤(아무것도 안 바꿈)', async () => {
    const adminToken = await install();
    const db = s.runtime.appServices!.db;
    const created = await sendJson(s.url, 'POST', '/admin/users', { email: 'second@example.test', isAdmin: true, addToWhitelist: true, pin: ADMIN.pin }, { token: adminToken });
    expect(created.status).toBe(200);

    await expect(runLocalAdminReset(db, { clearPin: false })).rejects.toMatchObject({ code: 'MANY_ADMINS', candidates: [ADMIN.email, 'second@example.test'] });
    await expect(runLocalAdminReset(db, { email: 'ghost@example.test', clearPin: true })).rejects.toBeInstanceOf(LocalResetError);
    expect(await s.runtime.appServices!.adminPin.hasPin()).toBe(true);
    expect((await getJson(s.url, '/admin/users', adminToken)).status).toBe(200);

    // 비활성 계정이면 다시 켠다
    await h.pg.query("UPDATE users SET is_active = FALSE WHERE email = 'second@example.test'");
    const r = await runLocalAdminReset(db, { email: 'SECOND@example.test', clearPin: false });
    expect(r).toMatchObject({ email: 'second@example.test', pinCleared: false, reactivated: true });
    expect(await s.runtime.appServices!.adminPin.hasPin()).toBe(true);
  }, 60_000);

  it('명령: 설치 위치·DB를 서버와 같은 설정으로 찾아 토큰을 화면에 한 번 보여 준다 (설치 전이면 멈춤)', async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));

    expect(isInstalled(getSettings())).toBe(false);
    expect(await runResetAdminCommand({ settings: getSettings(), clearPin: true })).toBe(1);

    await install();
    const db = s.runtime.appServices!.db;
    out.length = 0;
    const code = await runResetAdminCommand({
      settings: getSettings(),
      clearPin: true,
      // 시험 DB(PGlite)를 그대로 쓴다 — 명령이 연결을 끊어도 앱은 계속 쓰게 disconnect는 막음
      connect: async () => ({ ...db, disconnect: async () => undefined }),
    });
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain(ADMIN.email);
    expect(text).toContain('관리자 PIN을 지웠습니다');
    const token = /\n {2}([0-9a-f]{64})\n/.exec(text)?.[1];
    expect(token).toBeTruthy();
    expect((await sendJson(s.url, 'POST', '/auth/password/recovery/confirm', { token, newPassword: NEW_PW })).status).toBe(200);
  }, 60_000);
});
