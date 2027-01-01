import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ADMIN,
  createHarness,
  getJson,
  login,
  postComplete,
  sendJson,
  waitFor,
  type Harness,
  type Server,
} from '../test-support/runtime-harness';

// ── 알림함·개인 설정 API (단계 13) ───────────────────────────────────
// 로그인한 사람 자기 것만, 관리자 알림(백업 실패)은 관리자에게만, 개인 설정은 한 곳에 저장·잘못된 값 거절.

const USER = { email: 'member@example.test', password: 'Fake-Password-9' };

const AUTH_ONLY: [string, string, unknown][] = [
  ['GET', '/core/notifications', undefined],
  ['GET', '/core/notifications/unread-count', undefined],
  ['POST', '/core/notifications/read', {}],
  ['POST', '/core/notifications/clear', { which: 'all' }],
  ['GET', '/core/notifications/prefs', undefined],
  ['PUT', '/core/notifications/prefs', { prefs: [{ event: 'import.result', enabled: false }] }],
  ['POST', '/core/notifications/x/unread', undefined],
  ['DELETE', '/core/notifications/x', undefined],
  ['GET', '/core/users/me/settings', undefined],
  ['PATCH', '/core/users/me/settings', { timezone: 'UTC' }],
  ['POST', '/core/users/me/settings/migrate', {}],
];

let h: Harness;
let s: Server;
let adminToken: string;
let userToken: string;
let restoreConsole: () => void;

beforeEach(async () => {
  const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
  restoreConsole = () => spies.forEach((sp) => sp.mockRestore());
  h = await createHarness();
  // 백업 폴더 자리에 파일을 둬서 백업이 실패하게 한다
  const blocker = path.join(h.tmp, 'not-a-folder');
  fs.writeFileSync(blocker, 'x');
  h.setEnv('FIELDSTACK_BACKUP_DIR', blocker);
  s = await h.start();
  await postComplete(s.url);
  const services = s.runtime.appServices!;
  await services.userAuth.createUser(USER.email, USER.password, false, false);
  adminToken = (await login(s.url, ADMIN.email, ADMIN.password))!;
  userToken = (await login(s.url, USER.email, USER.password))!;
}, 30_000);

afterEach(async () => {
  await h.cleanup();
  restoreConsole();
});

interface Item {
  id: string;
  audience: string;
  event: string;
  title: string;
  link: string | null;
  readAt: string | null;
}

async function inbox(token: string, query = ''): Promise<{ items: Item[]; unread: { total: number; admin: number }; isAdmin: boolean }> {
  const r = await getJson(s.url, `/core/notifications${query}`, token);
  expect(r.status).toBe(200);
  return r.body.data as unknown as { items: Item[]; unread: { total: number; admin: number }; isAdmin: boolean };
}

describe('알림함 API', () => {
  it('로그인 안 하면 401', async () => {
    for (const [method, pathname, body] of AUTH_ONLY) {
      const r = method === 'GET' ? await getJson(s.url, pathname) : await sendJson(s.url, method, pathname, body);
      expect(r.status, `${method} ${pathname}`).toBe(401);
    }
  });

  it('백업 실패 → 관리자 알림함에만, 읽음·지우기는 자기 것만', async () => {
    const start = await sendJson(s.url, 'POST', '/admin/backups', {}, { token: adminToken });
    expect(start.status).toBe(202);
    await waitFor(async () => (await inbox(adminToken)).items.length > 0, 15_000);

    const admin = await inbox(adminToken);
    expect(admin.isAdmin).toBe(true);
    expect(admin.items).toHaveLength(1);
    expect(admin.items[0]).toMatchObject({ audience: 'admin', event: 'backup.failed', link: '#admin/backup', readAt: null });
    expect(admin.items[0]!.title).toMatch(/^즉시 백업 실패 \[BACKUP_/);
    expect(admin.unread).toEqual({ total: 1, admin: 1 });
    // 알림에 비밀값(DB 비밀번호·설치 코드)이 없다 — 문장은 관리자 백업 화면의 기록과 같음
    const text = JSON.stringify(admin.items);
    expect(text).not.toContain('fake-password');
    expect(text).not.toContain('TEST-CODE-0001');

    // 일반 사용자에게는 안 보이고, 관리자 필터를 줘도 안 보임
    const user = await inbox(userToken, '?audience=admin');
    expect(user.isAdmin).toBe(false);
    expect(user.items).toHaveLength(0);
    expect((await getJson(s.url, '/core/notifications/unread-count', userToken)).body.data).toEqual({ total: 0, admin: 0 });

    const id = admin.items[0]!.id;
    expect((await sendJson(s.url, 'POST', '/core/notifications/read', { ids: [id] }, { token: userToken })).body.data).toEqual({ changed: 0 });
    expect((await sendJson(s.url, 'DELETE', `/core/notifications/${id}`, undefined, { token: userToken })).status).toBe(404);
    expect((await sendJson(s.url, 'POST', '/core/notifications/read', { ids: [id] }, { token: adminToken })).body.data).toEqual({ changed: 1 });
    expect((await inbox(adminToken, '?unread=1')).items).toHaveLength(0);
    expect((await sendJson(s.url, 'POST', `/core/notifications/${id}/unread`, undefined, { token: adminToken })).status).toBe(200);
    expect((await sendJson(s.url, 'DELETE', `/core/notifications/${id}`, undefined, { token: adminToken })).status).toBe(200);
    expect((await inbox(adminToken)).items).toHaveLength(0);

    // 서버를 다시 켜도(기록 파일에서 맞추기) 이미 알린 실패는 다시 생기지 않음 — 지운 것도 되살아나지 않음
    await s.close();
    s = await h.start();
    adminToken = (await login(s.url, ADMIN.email, ADMIN.password))!;
    expect((await inbox(adminToken)).items).toHaveLength(0);
  });

  it('이벤트별 켜기/끄기 — 관리자 이벤트는 일반 사용자에게 없음, 끈 관리자는 백업 실패 알림을 안 받음', async () => {
    const userPrefs = await getJson(s.url, '/core/notifications/prefs', userToken);
    const events = (userPrefs.body.data as unknown as { prefs: { event: string }[] }).prefs.map((p) => p.event);
    expect(events).toContain('import.result');
    expect(events).not.toContain('backup.failed');
    expect((await sendJson(s.url, 'PUT', '/core/notifications/prefs', { prefs: [{ event: 'backup.failed', enabled: false }] }, { token: userToken })).status).toBe(400);

    const off = await sendJson(s.url, 'PUT', '/core/notifications/prefs', { prefs: [{ event: 'backup.failed', enabled: false }] }, { token: adminToken });
    expect(off.status).toBe(200);
    await sendJson(s.url, 'POST', '/admin/backups', {}, { token: adminToken });
    await waitFor(async () => (await getJson(s.url, '/admin/backups', adminToken)).body.data !== undefined && ((await getJson(s.url, '/admin/backups', adminToken)).body.data as unknown as { running: unknown; history: unknown[] }).history.length > 0, 15_000);
    expect((await inbox(adminToken)).items).toHaveLength(0);
  });

  it('개인 설정: 한 곳에 저장, 잘못된 시간대·통화 거절, 예전 값은 한 번만 옮김', async () => {
    const first = await getJson(s.url, '/core/users/me/settings', userToken);
    expect(first.body.data).toMatchObject({ timezone: null, currency: null, theme: null, startupRoute: null, saved: false });

    const moved = await sendJson(s.url, 'POST', '/core/users/me/settings/migrate', { theme: 'dark', startupRoute: 'marketplace' }, { token: userToken });
    expect(moved.body.data).toMatchObject({ migrated: ['theme', 'startupRoute'], prefs: { theme: 'dark', startupRoute: 'marketplace', saved: true } });

    expect((await sendJson(s.url, 'PATCH', '/core/users/me/settings', { timezone: 'Mars/Olympus' }, { token: userToken })).status).toBe(400);
    expect((await sendJson(s.url, 'PATCH', '/core/users/me/settings', { currency: 'BTC' }, { token: userToken })).status).toBe(400);
    expect((await sendJson(s.url, 'PATCH', '/core/users/me/settings', { themeName: 'neon' }, { token: userToken })).status).toBe(400);
    expect((await sendJson(s.url, 'PATCH', '/core/users/me/settings', { unknown: 1 }, { token: userToken })).status).toBe(400);
    expect((await sendJson(s.url, 'PATCH', '/core/users/me/settings', {}, { token: userToken })).status).toBe(400);

    const saved = await sendJson(s.url, 'PATCH', '/core/users/me/settings', { language: 'ko', timezone: 'Asia/Seoul', currency: 'USD', theme: 'light' }, { token: userToken });
    expect(saved.status).toBe(200);
    const after = await getJson(s.url, '/core/users/me/settings', userToken);
    expect(after.body.data).toEqual({ language: 'ko', timezone: 'Asia/Seoul', currency: 'USD', theme: 'light', themeName: null, startupRoute: 'marketplace', moduleOrder: null, languageSource: 'user', saved: true });
    // 테마(고대비)와 밝기 모드는 따로 저장
    const hc = await sendJson(s.url, 'PATCH', '/core/users/me/settings', { themeName: 'high-contrast' }, { token: userToken });
    expect(hc.body.data).toMatchObject({ theme: 'light', themeName: 'high-contrast' });
    // 다른 사람 설정은 그대로
    expect((await getJson(s.url, '/core/users/me/settings', adminToken)).body.data).toMatchObject({ currency: null, saved: false });
  });

  it('첫 로그인 언어 맞추기: 아직 정하지 않았을 때만 한 번, 본인이 고른 값은 덮어쓰지 않음', async () => {
    const detect = (token: string, body: unknown, headers: Record<string, string> = {}) =>
      sendJson(s.url, 'POST', '/core/users/me/settings/detect-language', body, { token, headers });

    // 새 사용자: 아직 아무도 정하지 않음 → 브라우저 목록의 첫 지원 언어(ko-KR → ko)
    expect((await getJson(s.url, '/core/users/me/settings', userToken)).body.data).toMatchObject({ language: 'en', languageSource: null });
    const first = await detect(userToken, { candidates: ['fr-FR', 'ko-KR', 'en-US'] });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ language: 'ko', languageSource: 'auto', saved: false });
    // 한 번 맞춘 뒤에는 다른 브라우저 언어가 와도 그대로
    expect((await detect(userToken, { candidates: ['en-US'] })).body.data).toMatchObject({ language: 'ko', languageSource: 'auto' });
    // 본인이 고르면 'user' — 그 뒤로도 그대로
    await sendJson(s.url, 'PATCH', '/core/users/me/settings', { language: 'en' }, { token: userToken });
    expect((await detect(userToken, { candidates: ['ko'] })).body.data).toMatchObject({ language: 'en', languageSource: 'user' });

    // 목록이 없으면 Accept-Language, 지원 언어가 없으면 서버 기본값(en)
    const services = s.runtime.appServices!;
    await services.userAuth.createUser('second@example.test', USER.password, false, false);
    const second = (await login(s.url, 'second@example.test', USER.password))!;
    expect((await detect(second, {}, { 'Accept-Language': 'de-DE,ko;q=0.8,en;q=0.5' })).body.data).toMatchObject({ language: 'ko', languageSource: 'auto' });
    await services.userAuth.createUser('third@example.test', USER.password, false, false);
    const third = (await login(s.url, 'third@example.test', USER.password))!;
    expect((await detect(third, { candidates: ['ja-JP', 'zh'] })).body.data).toMatchObject({ language: 'en', languageSource: 'auto' });
    expect((await detect(third, { candidates: 'ko' })).status).toBe(400);
  });
});
