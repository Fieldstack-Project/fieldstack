import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { inspectArchive } from '../backup/restore';
import {
  ADMIN,
  countUsers,
  createHarness,
  getJson,
  login,
  postComplete,
  sendJson,
  waitFor,
  type Harness,
  type Server,
} from '../test-support/runtime-harness';

// ── 관리자 백업·복원 API (단계 12) ─────────────────────────────────
// 관리자만 쓰고, 응답·로그·백업 파일 어디에도 비밀값(DB 비밀번호·S3 키)이 없고,
// 화면 복원은 미리보기 → PIN·이름 확인 → 복원 전 자동 백업 → 앱을 멈추고 바꿈 → 다시 시작 순서로 간다.

const USER = { email: 'member@example.test', password: 'Fake-Password-9' };
const DB_PASSWORD_IN_URL = 'fs:fake-password@';
const NAME = 'fieldstack-backup-20261222-000000-abcd.tar.gz';
const GUARDED: [string, string, unknown][] = [
  ['GET', '/admin/backups', undefined],
  ['POST', '/admin/backups', {}],
  ['PUT', '/admin/backups/settings', { schedule: { enabled: true, cron: '30 3 * * *', timezone: 'UTC' }, retention: { keepLast: 3, maxAgeDays: null }, includeSecretKey: false }],
  ['POST', `/admin/backups/${NAME}/preview`, { attachments: 'auto' }],
  ['POST', `/admin/backups/${NAME}/restore`, { attachments: 'auto', pin: ADMIN.pin, confirm: NAME }],
  ['GET', `/admin/backups/${NAME}/download`, undefined],
];

let h: Harness;
let s: Server;
let adminToken: string;
let userToken: string;
let logs: string[];
let restoreConsole: () => void;

beforeEach(async () => {
  logs = [];
  const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ''}` : String(a))).join(' '));
    }),
  );
  restoreConsole = () => spies.forEach((sp) => sp.mockRestore());
  h = await createHarness();
  s = await h.start();
  await postComplete(s.url);
  const services = s.runtime.appServices!;
  await services.userAuth.createUser(USER.email, USER.password, false, false);
  await services.whitelist.addRule({ type: 'email', value: USER.email, enabled: true });
  adminToken = (await login(s.url, ADMIN.email, ADMIN.password))!;
  userToken = (await login(s.url, USER.email, USER.password))!;
}, 30_000);

afterEach(async () => {
  await h.cleanup();
  restoreConsole();
});

interface Overview {
  running: unknown;
  list: { name: string; sidecar: { trigger: string } | null }[];
  history: { type: string; status: string; trigger: string; error: { code: string } | null }[];
}

async function overview(): Promise<Overview> {
  const r = await getJson(s.url, '/admin/backups', adminToken);
  expect(r.status).toBe(200);
  return r.body.data as unknown as Overview;
}

describe('관리자 백업 API', () => {
  it('모든 백업 API — 일반 사용자 403, 로그인 안 하면 401', async () => {
    for (const [method, pathname, body] of GUARDED) {
      const call = (token?: string) =>
        method === 'GET' ? getJson(s.url, pathname, token) : sendJson(s.url, method, pathname, body, token ? { token } : {});
      const got = [(await call(userToken)).status, (await call()).status];
      expect({ endpoint: `${method} ${pathname}`, got }).toEqual({ endpoint: `${method} ${pathname}`, got: [403, 401] });
    }
  });

  it('지금 백업 → 목록·기록·상태 화면, 미리보기, 화면 복원 (PIN·이름 확인, 복원 전 자동 백업, 다시 시작)', async () => {
    const auth = { token: adminToken };
    const start = await sendJson(s.url, 'POST', '/admin/backups', {}, auth);
    expect(start.status).toBe(202);
    await waitFor(async () => (await overview()).running === null, 15_000);
    let o = await overview();
    expect(o.list).toHaveLength(1);
    expect(o.history[0]).toMatchObject({ type: 'backup', status: 'ok', trigger: 'manual' });
    const name = o.list[0]!.name;

    // 상태 화면의 "최근 백업" 카드가 실제 기록
    const status = await getJson(s.url, '/admin/system/status', adminToken);
    const b = (status.body.data as unknown as { backups: { lastSuccess: { file: string } | null; recent: { name: string }[] } }).backups;
    expect(b.lastSuccess?.file).toBe(name);
    expect(b.recent.map((x) => x.name)).toEqual([name]);

    // 백업 파일 안에도 DB 비밀번호가 없다 (설정 사본에서 지움)
    const file = path.join(s.runtime.appServices!.backups.backupDir, name);
    const inspected = await inspectArchive(file, { keep: () => true });
    expect(inspected.problems).toEqual([]);
    expect(Buffer.concat([...inspected.kept.values()]).toString('latin1').includes(DB_PASSWORD_IN_URL)).toBe(false);
    expect(inspected.manifest!.config.removed).toContain('db.url의 비밀번호');

    // 설정: 잘못된 cron은 거절
    const bad = await sendJson(s.url, 'PUT', '/admin/backups/settings', { schedule: { enabled: true, cron: 'not a cron x', timezone: 'UTC' }, retention: { keepLast: 3, maxAgeDays: null }, includeSecretKey: false }, auth);
    expect(bad.status).toBe(400);
    const good = await sendJson(s.url, 'PUT', '/admin/backups/settings', { schedule: { enabled: true, cron: '0 4 * * *', timezone: 'UTC' }, retention: { keepLast: 5, maxAgeDays: 60 }, includeSecretKey: false }, auth);
    expect(good.status).toBe(200);
    expect(s.runtime.appServices!.scheduler.list().find((t) => t.name === 'core-backup')).toBeTruthy();

    // 백업 뒤에 바뀐 데이터
    await s.runtime.appServices!.userAuth.createUser('after@example.test', 'fake-password-7', false, false);
    const usersAfter = await countUsers(h.pg);

    // 미리보기: 아무것도 바꾸지 않음
    const preview = await sendJson(s.url, 'POST', `/admin/backups/${name}/preview`, { attachments: 'auto' }, auth);
    expect(preview.status).toBe(200);
    expect(preview.body.data).toMatchObject({ blocked: false, needsPreBackup: true, provider: 'postgres' });
    expect(await countUsers(h.pg)).toBe(usersAfter);
    expect((await sendJson(s.url, 'POST', '/admin/backups/../../etc/preview', {}, auth)).status).toBe(404);

    // PIN·확인 문구
    expect((await sendJson(s.url, 'POST', `/admin/backups/${name}/restore`, { attachments: 'auto', pin: '0000', confirm: name }, auth)).status).toBe(403);
    expect((await sendJson(s.url, 'POST', `/admin/backups/${name}/restore`, { attachments: 'auto', pin: ADMIN.pin, confirm: 'wrong' }, auth)).status).toBe(400);
    expect(await countUsers(h.pg)).toBe(usersAfter);

    // 복원
    const restore = await sendJson(s.url, 'POST', `/admin/backups/${name}/restore`, { attachments: 'auto', pin: ADMIN.pin, confirm: name }, auth);
    expect(restore.status).toBe(202);
    await waitFor(async () => {
      if (s.runtime.currentMode !== 'ready') return false;
      const hist = s.runtime.appServices?.backups.history() ?? [];
      return hist.some((x) => x.type === 'restore');
    }, 20_000);
    expect(await countUsers(h.pg)).toBe(usersAfter - 1);
    const token = await login(s.url, ADMIN.email, ADMIN.password);
    expect(token).toBeTruthy();
    adminToken = token!;
    o = await overview();
    expect(o.history[0]).toMatchObject({ type: 'restore', status: 'ok', trigger: 'admin-restore' });
    expect(o.list.some((x) => x.sidecar?.trigger === 'pre-restore')).toBe(true);
    expect(await login(s.url, 'after@example.test', 'fake-password-7')).toBeNull();

    // 받기 — PIN 확인 증표가 필요하다 (GET이라 본문 PIN 대신 /admin/pin/verify로 받은 증표를 헤더에)
    const noPin = await fetch(`${s.url}/admin/backups/${name}/download`, { headers: { Authorization: `Bearer ${adminToken}` } });
    expect(noPin.status).toBe(403);
    expect(noPin.headers.get('x-admin-pin')).toBe('required');
    const grant = await sendJson(s.url, 'POST', '/admin/pin/verify', { pin: ADMIN.pin }, { token: adminToken });
    const pinToken = (grant.body.data as { token: string }).token;
    const dl = await fetch(`${s.url}/admin/backups/${name}/download`, {
      headers: { Authorization: `Bearer ${adminToken}`, 'X-Admin-Pin-Token': pinToken },
    });
    expect(dl.status).toBe(200);
    expect(Buffer.from(await dl.arrayBuffer()).length).toBe(fs.statSync(file).size);

    // 감사 로그 (F4): 복원으로 DB가 바뀌어도 백업 기록 파일에서 백업·복원 결과를 다시 채운다 (누가 했는지 포함)
    type AuditRow = { action: string; result: string; actorEmail: string | null; target: string | null; detail: string | null };
    const auditItems = async () =>
      ((await getJson(s.url, '/admin/audit?category=backup&pageSize=50', adminToken)).body.data as unknown as { items: AuditRow[] }).items;
    await waitFor(async () => (await auditItems()).some((i) => i.action === 'backup.restore'), 5_000);
    const items = await auditItems();
    expect(items.find((i) => i.action === 'backup.restore')).toMatchObject({ result: 'success', actorEmail: ADMIN.email, target: `backup:${name}` });
    const creates = items.filter((i) => i.action === 'backup.create');
    expect(creates.map((i) => i.detail).sort()).toEqual(['복원 전 자동', '직접']);
    expect(creates.every((i) => i.actorEmail === ADMIN.email && i.result === 'success')).toBe(true);
    expect(items.find((i) => i.action === 'backup.download')).toMatchObject({ target: `backup:${name}` });
    // 같은 기록을 두 번 넣지 않음 (다시 켜도)
    await s.runtime.appServices!.audit.syncHistory(s.runtime.appServices!.backups.history());
    expect((await auditItems()).filter((i) => i.action === 'backup.create')).toHaveLength(2);

    // 응답·로그에 DB 비밀번호 없음
    const all = JSON.stringify(await overview()) + JSON.stringify(preview.body) + logs.join('\n');
    expect(all.includes(DB_PASSWORD_IN_URL)).toBe(false);
  }, 60_000);
});
