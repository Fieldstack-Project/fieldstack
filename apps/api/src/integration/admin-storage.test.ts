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

// ── 저장소 관리 API (단계 11) ──────────────────────────────────
// 관리자만 쓰고, S3 키는 응답·로그·상태 화면 어디에도 없으며, NAS가 끊기면 상태 화면에 저장소별 이유가 보인다.

const USER = { email: 'member@example.test', password: 'Fake-Password-9' };
const FAKE_ACCESS = 'FAKEACCESSKEYID0099887766';
const FAKE_SECRET = 'fake-s3-secret-access-key-abcdef-123456';

let h: Harness;
let s: Server;
let adminToken: string;
let userToken: string;
let logs: string[];
let restore: () => void;

beforeEach(async () => {
  logs = [];
  const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ''}` : String(a))).join(' '));
    }),
  );
  restore = () => spies.forEach((sp) => sp.mockRestore());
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
  restore();
});

const MOVE_ID = 'mv-00000000-0000-4000-8000-000000000000';
const GUARDED: [string, string, unknown][] = [
  ['GET', '/admin/storage', undefined],
  ['POST', '/admin/storage/backends', { kind: 'nas', name: 'x', path: '/mnt/x' }],
  ['PATCH', '/admin/storage/backends/local', { name: 'y' }],
  ['DELETE', '/admin/storage/backends/nas-abc', {}],
  ['POST', '/admin/storage/backends/local/test', {}],
  ['PUT', '/admin/storage/rules', { scope: '*', backendId: 'local' }],
  ['POST', '/admin/storage/moves/preview', { from: 'local', to: 'nas-abc' }],
  ['POST', '/admin/storage/moves', { from: 'local', to: 'nas-abc' }],
  ['GET', `/admin/storage/moves/${MOVE_ID}`, undefined],
  ['POST', `/admin/storage/moves/${MOVE_ID}/cleanup`, {}],
];

describe('저장소 관리 API', () => {
  // 엔드포인트마다 설치를 새로 하면 전체 시험 부하에서 준비가 10초를 넘으므로, 한 번 설치하고 모두 확인한다.
  it('모든 저장소 관리 API — 일반 사용자 403, 로그인 안 하면 401', async () => {
    for (const [method, pathname, body] of GUARDED) {
      const call = (token?: string) =>
        method === 'GET'
          ? getJson(s.url, pathname, token)
          : sendJson(s.url, method, pathname, body, token ? { token } : {});
      const got = [(await call(userToken)).status, (await call()).status, (await call('not-a-real-token')).status];
      expect({ endpoint: `${method} ${pathname}`, got }).toEqual({
        endpoint: `${method} ${pathname}`,
        got: [403, 401, 401],
      });
    }
  });

  it('NAS·S3 추가·시험·기본값·끊김이 상태 화면에 보이고, S3 키는 어디에도 보이지 않는다', async () => {
    const auth = { token: adminToken };
    // NAS (임시 폴더)
    const nasPath = path.join(h.tmp, 'nas-share');
    fs.mkdirSync(nasPath);
    const nas = await sendJson(s.url, 'POST', '/admin/storage/backends', { kind: 'nas', name: '시험 NAS', path: nasPath }, auth);
    expect(nas.status).toBe(201);
    const nasId = String(nas.body.data!['id']);
    expect(nas.body.data!['test']).toMatchObject({ ok: true });

    // S3 (닿지 않는 주소 — 가짜 키): 추가는 되고 시험은 연결 실패로 이유가 남음
    const s3 = await sendJson(
      s.url,
      'POST',
      '/admin/storage/backends',
      { kind: 's3', name: '시험 S3', endpoint: 'http://127.0.0.1:9', bucket: 'fs-test', region: 'us-east-1', pathStyle: true, accessKeyId: FAKE_ACCESS, secretAccessKey: FAKE_SECRET, pin: ADMIN.pin },
      auth,
    );
    expect(s3.status).toBe(201);
    expect(s3.body.data!['test']).toMatchObject({ ok: false, code: expect.stringMatching(/STORAGE_(NETWORK|TIMEOUT)/) });

    // 잘못된 입력: 값은 오류에 넣지 않음
    const bad = await sendJson(s.url, 'POST', '/admin/storage/backends', { kind: 's3', name: 'b', endpoint: 'x', bucket: 'B!', accessKeyId: FAKE_ACCESS, secretAccessKey: '' }, auth);
    expect(bad.status).toBe(400);

    // 기본값 → NAS
    expect((await sendJson(s.url, 'PUT', '/admin/storage/rules', { scope: '*', backendId: nasId }, auth)).status).toBe(200);
    expect((await sendJson(s.url, 'PUT', '/admin/storage/rules', { scope: 'bad scope!', backendId: nasId }, auth)).status).toBe(400);
    const list = await getJson(s.url, '/admin/storage', adminToken);
    const backends = list.body.data!['backends'] as { id: string; isDefault: boolean; credentials: { hint: string } | null }[];
    expect(backends.find((b) => b.id === nasId)?.isDefault).toBe(true);
    expect(backends.find((b) => b.id.startsWith('s3-'))?.credentials?.hint).toBe('••••7766');

    // NAS 끊김 → 상태 화면에 저장소별 이유, 다른 것은 정상
    fs.renameSync(nasPath, `${nasPath}-off`);
    const status = await getJson(s.url, '/admin/system/status', adminToken);
    const d = status.body.data as unknown as {
      summary: { problems: { level: string; area: string; message: string }[] };
      storage: { items: { id: string; state: string; lastError: string | null }[] };
      db: { health: { status: string } };
    };
    expect(d.db.health.status).toBe('ok');
    expect(d.storage.items.find((b) => b.id === 'local')?.state).toBe('ok');
    expect(d.storage.items.find((b) => b.id === nasId)).toMatchObject({ state: 'error', lastError: expect.stringContaining('STORAGE_PATH_MISSING') });
    expect(d.summary.problems.some((p) => p.area === 'storage' && p.level === 'error' && p.message.includes('시험 NAS'))).toBe(true);
    expect(d.summary.problems.some((p) => p.area === 'storage' && p.message.includes('시험 S3'))).toBe(true);

    // 옮기기 미리보기 (끊긴 저장소 → 실행 못 함, 아무것도 안 바뀜)
    const preview = await sendJson(s.url, 'POST', '/admin/storage/moves/preview', { from: 'local', to: nasId }, auth);
    expect(preview.status).toBe(200);
    expect(preview.body.data).toMatchObject({ canRun: false });

    // 다시 연결 → 시험 성공
    fs.renameSync(`${nasPath}-off`, nasPath);
    const retest = await sendJson(s.url, 'POST', `/admin/storage/backends/${nasId}/test`, {}, auth);
    expect(retest.body.data!['test']).toMatchObject({ ok: true });

    // 쓰는 중인 저장소는 지우지 못함
    expect((await sendJson(s.url, 'DELETE', `/admin/storage/backends/${nasId}`, { pin: ADMIN.pin }, auth)).status).toBe(409);

    // 옮기기 실행 (옮길 파일 없음) → 끝남
    const start = await sendJson(s.url, 'POST', '/admin/storage/moves', { from: 'local', to: nasId }, auth);
    expect(start.status).toBe(202);
    const jobId = String(start.body.data!['id']);
    await waitFor(async () => (await getJson(s.url, `/admin/storage/moves/${jobId}`, adminToken)).body.data?.['running'] === false);
    expect(((await getJson(s.url, `/admin/storage/moves/${jobId}`, adminToken)).body.data!['job'] as { status: string }).status).toBe('done');

    // 비밀값: 모든 응답·로그·DB 설정 칸에 없음
    const texts = [JSON.stringify(s3.body), JSON.stringify(bad.body), JSON.stringify(list.body), JSON.stringify(status.body), logs.join('\n')];
    for (const t of texts) {
      expect(t).not.toContain(FAKE_SECRET);
      expect(t).not.toContain(FAKE_ACCESS);
    }
    const rows = await s.runtime.appServices!.db.query<{ config: string; secret_ciphertext: string | null }>('SELECT config, secret_ciphertext FROM storage_backends');
    expect(JSON.stringify(rows)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(rows)).not.toContain(FAKE_ACCESS);
  });
});
