import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveModulesDir } from '../modules-dir';
import { findModuleTables } from '../setup/reset-tables';
import { withoutRandomIds } from '../test-support/leak-check';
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

// 보안 보강 (단계 4 뒤): PIN 4~6자리, PIN·로그인·TOTP 시도 제한, 모듈 API 관리자 확인, 완전 초기화가 모듈 표도 지움.

let h: Harness;
let s: Server;

beforeEach(async () => {
  pinToken = null;
  h = await createHarness();
  s = await h.start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await h.cleanup();
});

async function install(pin = ADMIN.pin) {
  const r = await postComplete(s.url, { admin: { ...ADMIN, pin }, db: DB_INPUT });
  expect(r.status).toBe(200);
  expect(r.events.some((e) => e.status === 'error')).toBe(false);
  expect(s.runtime.currentMode).toBe('ready');
}

// PIN 확인은 관리자 로그인이 있어야 한다 (5부 F5 ④ — 로그인 없이 PIN을 맞혀 보는 길을 막음)
let pinToken: string | null = null;
async function pinVerify(pin: string) {
  pinToken ??= await login(s.url, ADMIN.email, ADMIN.password);
  return sendJson(s.url, 'POST', '/auth/pin/verify', { pin }, { token: pinToken ?? '' });
}

describe('관리자 PIN 자릿수 (4~6자리)', () => {
  it.each(['1235', '12346', '135790'])('설치 때 %s 자리 PIN을 정하고 확인할 수 있다', async (pin) => {
    await install(pin);
    expect((await pinVerify(pin)).status).toBe(200);
  });

  it.each(['123', '1234567', '12a4', 'abcd', ''])('설치 때 "%s"는 거절한다 (400)', async (pin) => {
    const r = await postComplete(s.url, { admin: { ...ADMIN, pin }, db: DB_INPUT });
    expect(r.status).toBe(400);
    expect(s.runtime.currentMode).toBe('setup');
  });

  it('PIN 변경: 5·6자리는 되고 3·7자리·숫자 아닌 값은 거절, 거절해도 기존 PIN 유지', async () => {
    await install('4826');
    const token = (await login(s.url, ADMIN.email, ADMIN.password))!;
    const change = (currentPin: string, newPin: string) =>
      sendJson(s.url, 'POST', '/admin/change-pin', { currentPin, newPin }, { token });

    for (const bad of ['123', '1234567', '12ab', '', '1111', '56789', '654321']) {
      expect((await change('4826', bad)).status).toBe(400);
    }
    expect((await pinVerify('4826')).status).toBe(200);

    expect((await change('4826', '24680')).status).toBe(200);
    expect((await pinVerify('24680')).status).toBe(200);
    expect((await pinVerify('4826')).status).toBe(401);

    expect((await change('24680', '135791')).status).toBe(200);
    expect((await pinVerify('135791')).status).toBe(200);
  });

  it('이미 정해 둔 4자리 PIN은 그대로 통하고, 다시 정하라고 하지 않는다', async () => {
    await install('4826');
    const token = (await login(s.url, ADMIN.email, ADMIN.password))!;
    expect((await sendJson(s.url, 'POST', '/admin/verify-pin', { pin: '4826' }, { token })).status).toBe(200);
    expect((await pinVerify('4826')).status).toBe(200);
    // 서버를 다시 켜도 같음 (PIN 저장값을 바꾸지 않음)
    const before = await h.pg.query<{ pin_hash: string }>('SELECT pin_hash FROM admin_pin');
    await s.close();
    s = await h.start();
    expect((await pinVerify('4826')).status).toBe(200);
    const after = await h.pg.query<{ pin_hash: string }>('SELECT pin_hash FROM admin_pin');
    expect(after.rows[0]?.pin_hash).toBe(before.rows[0]?.pin_hash);
    expect(before.rows[0]?.pin_hash).toMatch(/^\$2[aby]\$/); // bcrypt 해시
  });

  it.each(['1111', '00000', '999999', '1234', '23456', '012345', '4321', '98765', '987654'])(
    '설치 때 쉬운 PIN %s는 거절한다 (400, EASY_PIN)',
    async (pin) => {
      const r = await postComplete(s.url, { admin: { ...ADMIN, pin }, db: DB_INPUT });
      expect(r.status).toBe(400);
      expect(s.runtime.currentMode).toBe('setup');
      expect(r.json).toMatchObject({ code: 'EASY_PIN' });
    },
  );

  it('PIN 변경: 쉬운 새 PIN은 현재 PIN을 확인하기 전에 거절하고 시도 횟수도 쓰지 않는다', async () => {
    await install();
    const token = (await login(s.url, ADMIN.email, ADMIN.password))!;
    for (let i = 0; i < 6; i++) {
      const r = await sendJson(s.url, 'POST', '/admin/change-pin', { currentPin: ADMIN.pin, newPin: '0000' }, { token });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ code: 'EASY_PIN' });
    }
    expect((await pinVerify(ADMIN.pin)).status).toBe(200);
    expect((await sendJson(s.url, 'POST', '/admin/change-pin', { currentPin: ADMIN.pin, newPin: '9012' }, { token })).status).toBe(200);
    expect((await pinVerify('9012')).status).toBe(200);
  });

  it('이미 정해 둔 쉬운 PIN(예: 1234)도 확인은 그대로 된다 — 확인할 때는 검사하지 않음', async () => {
    await install();
    const token = (await login(s.url, ADMIN.email, ADMIN.password))!;
    const { hashPassword } = await import('@fieldstack/core');
    await h.pg.query('UPDATE admin_pin SET pin_hash = $1 WHERE id = 1', [await hashPassword('1234')]);
    expect((await pinVerify('1234')).status).toBe(200);
    expect((await sendJson(s.url, 'POST', '/admin/verify-pin', { pin: '1234' }, { token })).status).toBe(200);
    // 현재 PIN이 쉬운 PIN이어도 다른 PIN으로 바꿀 수 있다
    expect((await sendJson(s.url, 'POST', '/admin/change-pin', { currentPin: '1234', newPin: '1212' }, { token })).status).toBe(200);
    expect((await pinVerify('1212')).status).toBe(200);
  });

  it('예전 설치 마법사가 받던 긴 PIN(예: 8자리)도 확인은 된다', async () => {
    await install('4826');
    const { hashPassword } = await import('@fieldstack/core');
    await h.pg.query('UPDATE admin_pin SET pin_hash = $1 WHERE id = 1', [await hashPassword('12345678')]);
    expect((await pinVerify('12345678')).status).toBe(200);
  });
});

describe('PIN 시도 제한', () => {
  beforeEach(async () => {
    await install('4826');
  });

  it('5번 틀리면 잠기고, 잠금 중에는 맞는 PIN도 거절하며, 복구 토큰 경로도 같이 잠긴다', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await pinVerify('0000')).status);
    expect(statuses).toEqual([401, 401, 401, 401, 429]);

    const locked = await pinVerify('4826');
    expect(locked.status).toBe(429);
    expect(locked.body['code']).toBe('TOO_MANY_ATTEMPTS');
    expect(locked.body['retryAfterSeconds']).toBeGreaterThan(0);
    expect(locked.body['retryAfterSeconds']).toBeLessThanOrEqual(60);
    expect(Object.keys(locked.body).sort()).toEqual(['code', 'error', 'retryAfterSeconds', 'success']);

    const adminId = (await h.pg.query<{ id: string }>('SELECT id FROM users')).rows[0]!.id;
    // 복구 토큰 발급은 관리자 로그인도 필요하다 — 로그인해도 PIN이 잠겨 있으면 막힘
    const adminToken = (await login(s.url, ADMIN.email, ADMIN.password))!;
    const recovery = await sendJson(s.url, 'POST', '/auth/password/recovery/issue', { userId: adminId, adminPin: '4826' }, { token: adminToken });
    expect(recovery.status).toBe(429);
    expect(JSON.stringify(recovery.body)).not.toContain('adminToken');
  });

  it('서버를 다시 켜도 잠금이 유지된다', async () => {
    for (let i = 0; i < 5; i++) await pinVerify('0000');
    await s.close();
    s = await h.start();
    expect(s.runtime.currentMode).toBe('ready');
    expect((await pinVerify('4826')).status).toBe(429);
  });

  it('맞히면 횟수가 처음으로 돌아간다', async () => {
    for (let i = 0; i < 4; i++) await pinVerify('0000');
    expect((await pinVerify('4826')).status).toBe(200);
    const rows = await h.pg.query('SELECT * FROM auth_attempts');
    expect(rows.rows).toHaveLength(0);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await pinVerify('0000')).status);
    expect(statuses).toEqual([401, 401, 401, 401]);
  });

  it('관리자 화면의 PIN 확인(verify-pin·초기화)도 같은 기록을 쓴다', async () => {
    const token = (await login(s.url, ADMIN.email, ADMIN.password))!;
    for (let i = 0; i < 3; i++) await pinVerify('0000');
    expect((await sendJson(s.url, 'POST', '/admin/verify-pin', { pin: '1111' }, { token })).status).toBe(403);
    expect((await sendJson(s.url, 'POST', '/admin/factory-reset', { pin: '1111' }, { token })).status).toBe(429);
    const reset = await sendJson(s.url, 'POST', '/admin/factory-reset', { pin: '4826' }, { token });
    expect(reset.status).toBe(429);
    expect(s.runtime.currentMode).toBe('ready');
  });

  it('실패·잠금은 로그에 남기지만 PIN 값은 찍지 않는다', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    for (let i = 0; i < 6; i++) await pinVerify('987654');
    await pinVerify('4826');
    const all = withoutRandomIds(lines.join('\n'));
    expect(all).toContain('확인 실패');
    expect(all).toContain('잠금');
    expect(all).not.toContain('987654');
    expect(all).not.toContain('4826');
  });
});

describe('로그인·TOTP 시도 제한', () => {
  beforeEach(async () => {
    await install();
  });

  const tryLogin = (email: string, password: string) => sendJson(s.url, 'POST', '/auth/login', { email, password });

  it('5번 틀리면 잠기고, 잠금 중에는 맞는 비밀번호도 거절한다', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await tryLogin(ADMIN.email, 'wrong-password')).status);
    expect(statuses).toEqual([401, 401, 401, 401, 429]);
    expect((await tryLogin(ADMIN.email, ADMIN.password)).status).toBe(429);
  });

  it('없는 계정·허용 안 된 이메일도 같은 문구와 같은 잠금 — 계정이 있는지 드러나지 않는다', async () => {
    const existing = await tryLogin(ADMIN.email, 'wrong-password');
    const missing = await tryLogin('nobody@example.test', 'wrong-password');
    expect(missing.status).toBe(existing.status);
    expect(missing.body).toEqual(existing.body);

    // 다른 IP 기록과 섞이지 않게: 잠금은 IP 기준으로도 걸리므로, 같은 IP에서 이미 2번 틀린 상태
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await tryLogin('nobody@example.test', 'x')).status);
    expect(statuses).toEqual([401, 401, 429]);
  });

  it('맞으면 횟수가 처음으로 돌아간다', async () => {
    for (let i = 0; i < 4; i++) await tryLogin(ADMIN.email, 'wrong-password');
    expect(await login(s.url, ADMIN.email, ADMIN.password)).toBeTruthy();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await tryLogin(ADMIN.email, 'wrong-password')).status);
    expect(statuses).toEqual([401, 401, 401, 401]);
  });

  it('TOTP 확인도 5번 틀리면 잠긴다', async () => {
    const statuses: number[] = [];
    const challengeId = '00000000-0000-4000-8000-000000000000';
    for (let i = 0; i < 6; i++) {
      statuses.push((await sendJson(s.url, 'POST', '/auth/totp/verify', { challengeId, code: '000000' })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 429, 429]);
  });
});

describe('모듈 API 관리자 확인', () => {
  const USER = { email: 'member@example.test', password: 'Fake-Password-9' };
  let adminToken: string;
  let userToken: string;

  beforeEach(async () => {
    await install();
    const services = s.runtime.appServices!;
    await services.userAuth.createUser(USER.email, USER.password, false, false);
    await services.whitelist.addRule({ type: 'email', value: USER.email, enabled: true });
    adminToken = (await login(s.url, ADMIN.email, ADMIN.password))!;
    userToken = (await login(s.url, USER.email, USER.password))!;
  });

  it('일반 사용자: 모듈 다시 읽기·설치는 403, 로그인 안 하면 401', async () => {
    for (const pathname of ['/core/modules/reload', '/core/modules/ledger/install']) {
      expect((await sendJson(s.url, 'POST', pathname, {}, { token: userToken })).status).toBe(403);
      expect((await sendJson(s.url, 'POST', pathname, {})).status).toBe(401);
    }
  });

  it('관리자는 다시 읽을 수 있고, 일반 사용자는 자기 모듈 목록·켜기/끄기를 그대로 쓴다', async () => {
    // 관리자는 권한 검사를 통과한다 (시험 환경에서는 모듈 코드 import가 경로의 빈칸 때문에 실패할 수 있어 401/403이 아닌지만 본다)
    const reload = await sendJson(s.url, 'POST', '/core/modules/reload', {}, { token: adminToken });
    expect([401, 403]).not.toContain(reload.status);
    // 일반 사용자의 자기 모듈 API는 로그인만으로 통과한다 (/core/modules/me·toggle은 core getDb() 싱글턴을 써서
    // 시험 환경(PGlite)에서는 500이 날 수 있으므로 권한 오류(401/403)가 아닌지만 본다)
    for (const r of [
      await getJson(s.url, '/core/modules', userToken),
      await getJson(s.url, '/core/modules/me', userToken),
      await sendJson(s.url, 'PATCH', '/core/modules/ledger/toggle', {}, { token: userToken }),
    ]) {
      expect([401, 403]).not.toContain(r.status);
    }
    expect((await getJson(s.url, '/core/modules', userToken)).status).toBe(200);
  });
});

describe('초기화 범위', () => {
  async function runModuleMigrations() {
    const { FileMigrationRunner } = await import('@fieldstack/core');
    const db = s.runtime.appServices!.db;
    for (const name of ['ledger', 'subscription', 'media']) {
      await new FileMigrationRunner(db, name, `${resolveModulesDir()}/${name}/backend/migrations`).run();
    }
  }

  async function tableExists(name: string): Promise<boolean> {
    const r = await h.pg.query<{ n: number }>(
      "SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1",
      [name],
    );
    return (r.rows[0]?.n ?? 0) > 0;
  }

  it('모듈 마이그레이션 파일에서 모듈 표를 찾는다', () => {
    const found = Object.fromEntries(findModuleTables(resolveModulesDir()).map((m) => [m.module, m.tables]));
    expect(found['ledger']).toEqual(expect.arrayContaining(['ledger_entries', 'ledger_categories', 'ledger_payment_methods']));
    expect(found['subscription']).toEqual(
      expect.arrayContaining(['subscription_services', 'subscription_price_history', 'subscription_notes', 'subscription_status_history']),
    );
    expect(found['media']).toEqual(
      expect.arrayContaining(['media_works', 'media_entries', 'media_watch_runs', 'media_reviews', 'media_owned', 'media_links', 'media_categories']),
    );
    const media = found['media']!;
    expect(media.indexOf('media_watch_runs')).toBeLessThan(media.indexOf('media_entries'));
    expect(media.indexOf('media_entries')).toBeLessThan(media.indexOf('media_works'));
    // 참조하는 표(이력)가 참조되는 표(구독)보다 먼저 지워진다
    const sub = found['subscription']!;
    expect(sub.indexOf('subscription_price_history')).toBeLessThan(sub.indexOf('subscription_services'));
  });

  it('완전 초기화는 모듈 표도 지워서, 다시 설치하면 모듈 표가 비어 있다', async () => {
    await install();
    await runModuleMigrations();
    const userId = (await h.pg.query<{ id: string }>('SELECT id FROM users')).rows[0]!.id;
    await h.pg.query("INSERT INTO ledger_categories (user_id, name, type) VALUES ($1, 'fake-category', 'expense')", [userId]);
    await h.pg.query(
      "INSERT INTO subscription_services (user_id, service_name, current_amount, billing_cycle, billing_day, next_payment_date) VALUES ($1, 'fake-sub', 1000, 'monthly', 1, '2027-01-01')",
      [userId],
    );
    const workId = (await h.pg.query<{ id: string }>("INSERT INTO media_works (user_id, kind, title_ko) VALUES ($1, 'series', 'fake-work') RETURNING id", [userId])).rows[0]!.id;
    const entryId = (await h.pg.query<{ id: string }>("INSERT INTO media_entries (user_id, work_id, entry_type) VALUES ($1, $2, 'season') RETURNING id", [userId, workId])).rows[0]!.id;
    await h.pg.query("INSERT INTO media_watch_runs (user_id, entry_id, run_number, status) VALUES ($1, $2, 1, 'completed')", [userId, entryId]);
    await h.pg.query("INSERT INTO media_reviews (user_id, work_id, body) VALUES ($1, $2, 'fake-review')", [userId, workId]);

    const token = (await login(s.url, ADMIN.email, ADMIN.password))!;
    const reset = await sendJson(s.url, 'POST', '/admin/factory-reset', { pin: ADMIN.pin }, { token });
    expect(reset.status).toBe(200);
    expect(reset.body.data?.['failedTables']).toBeUndefined();

    for (const t of ['ledger_categories', 'ledger_entries', 'subscription_services', 'subscription_status_history', 'media_works', 'media_watch_runs', 'media_reviews', 'users', 'auth_attempts', '_migrations']) {
      expect(await tableExists(t), t).toBe(false);
    }

    // 같은 프로세스에서 설치 화면 → 다시 설치 → 모듈 표가 새로 생기고 비어 있음
    await vi.waitFor(() => expect(s.runtime.currentMode).toBe('setup'), { timeout: 5000 });
    await install();
    await runModuleMigrations();
    const n = await h.pg.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM ledger_categories');
    expect(n.rows[0]?.n).toBe(0);
    const m = await h.pg.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM subscription_services');
    expect(m.rows[0]?.n).toBe(0);
    const w = await h.pg.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM media_works');
    expect(w.rows[0]?.n).toBe(0);
  });

  it('부분 초기화는 공유 링크만 비우고 모듈 데이터·계정은 남긴다', async () => {
    await install();
    await runModuleMigrations();
    const userId = (await h.pg.query<{ id: string }>('SELECT id FROM users')).rows[0]!.id;
    await h.pg.query("INSERT INTO ledger_categories (user_id, name, type) VALUES ($1, 'fake-category', 'expense')", [userId]);
    const token = (await login(s.url, ADMIN.email, ADMIN.password))!;
    expect((await sendJson(s.url, 'POST', '/admin/partial-reset', { pin: ADMIN.pin }, { token })).status).toBe(200);
    const n = await h.pg.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM ledger_categories');
    expect(n.rows[0]?.n).toBe(1);
    expect(await login(s.url, ADMIN.email, ADMIN.password)).toBeTruthy();
  });
});
