import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { pgliteProvider } from '../test-support/pglite-db';
import {
  ADMIN,
  DB_INPUT,
  SETUP_CODE,
  countUsers,
  createHarness,
  getJson,
  login,
  postComplete,
  sendJson,
  waitFor,
  type Harness,
} from '../test-support/runtime-harness';

// 설치 흐름 (단계 4): 단계별 재시도, 중복 등록 방지, 재시작 없는 전환,
// DB 장애·설치 파일 누락을 새 설치와 구분. 모두 임시 폴더 + PGlite(메모리 안 PostgreSQL)에서.

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.cleanup();
});

function lockFile() {
  return path.join(h.dataDir, 'installed.lock');
}
function configFile() {
  return path.join(h.dataDir, 'fieldstack.config.json');
}
function setupStateFile() {
  return path.join(h.dataDir, 'setup-state.json');
}

/** connect 때 오류를 던지는 DB (code를 붙여 pg 오류처럼) */
function failingConnect(code: string, message: string) {
  return async (): Promise<DbProvider> => {
    throw Object.assign(new Error(message), { code });
  };
}

describe('새 설치 → 재시작 없이 로그인', () => {
  it('설치 코드 없이는 설치 API를 못 쓴다', async () => {
    const s = await h.start();
    const status = await getJson(s.url, '/setup/status');
    expect(status.body.data).toMatchObject({ installed: false, ready: false, state: 'setup', setupCodeRequired: true });

    const noCode = await postComplete(s.url, undefined, null);
    expect(noCode.status).toBe(403);
    expect(noCode.json?.['code']).toBe('SETUP_CODE_REQUIRED');
    const wrong = await postComplete(s.url, undefined, 'WRONG-CODE-0000');
    expect(wrong.status).toBe(403);
    const dbTest = await sendJson(s.url, 'POST', '/setup/db/test', DB_INPUT);
    expect(dbTest.status).toBe(403);
    expect(await countUsers(h.pg)).toBe(0);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('환경변수로 정한 JWT 비밀값이 짧으면 이름만 알려 주고 설치를 막는다 (없는 것은 괜찮음)', async () => {
    const shortValue = 'too-short-refresh-secret';
    h.setEnv('NODE_ENV', 'production');
    h.setEnv('JWT_REFRESH_SECRET', shortValue);
    const s = await h.start();
    const status = await getJson(s.url, '/setup/status');
    expect(status.body.data).toMatchObject({
      state: 'setup',
      secrets: {
        warnings: [{ name: 'JWT_REFRESH_SECRET', problem: 'too_short' }],
      },
    });
    expect(JSON.stringify(status.body)).not.toContain(shortValue);
    const blocked = await postComplete(s.url);
    expect(blocked.events).toEqual([]);
    expect(blocked.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(blocked.json)).toContain('JWT_REFRESH_SECRET');
    expect(JSON.stringify(blocked.json)).not.toContain(shortValue);
    expect(await countUsers(h.pg)).toBe(0);
  });

  it('설치가 끝나면 같은 프로세스·같은 포트에서 앱 모드가 되고 바로 로그인된다', async () => {
    const s = await h.start();
    const verify = await sendJson(s.url, 'POST', '/setup/verify-code', {}, { setupCode: 'test-code-0001' });
    expect(verify.status).toBe(200); // 대소문자·하이픈 무시

    const r = await postComplete(s.url);
    expect(r.status).toBe(200);
    const done = r.events.filter((e) => e.status === 'done').map((e) => e.step);
    expect(done).toEqual(['db_connect', 'db_check', 'db_migrate', 'admin_create', 'config_save', 'lock_write', 'app_start', 'session']);
    expect(r.events.some((e) => e.status === 'error')).toBe(false);

    const status = await getJson(s.url, '/setup/status');
    expect(status.body.data).toMatchObject({ installed: true, ready: true, state: 'ready' });
    const health = await getJson(s.url, '/health');
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ status: 'ok', mode: 'ready', installed: true, ready: true, db: { status: 'ok' } });
    expect((await getJson(s.url, '/health/ready')).status).toBe(200);

    expect(await login(s.url, ADMIN.email, ADMIN.password)).toBeTruthy();
    expect(s.runtime.startCount).toBe(1);

    // 설치 표시·설정은 데이터 루트에, 진행 기록은 지워짐
    expect(fs.existsSync(lockFile())).toBe(true);
    expect(fs.existsSync(setupStateFile())).toBe(false);
    const config = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { installId?: string; db: { url: string } };
    expect(config.installId).toBeTruthy();
    if (process.platform !== 'win32') {
      expect(fs.statSync(configFile()).mode & 0o777).toBe(0o600);
    }

    // 설치 뒤 다시 설치 요청 → 409, 관리자는 하나
    const again = await postComplete(s.url, { admin: { ...ADMIN, email: 'intruder@example.test' }, db: DB_INPUT });
    expect(again.status).toBe(409);
    expect(again.json?.['code']).toBe('ALREADY_INSTALLED');
    expect(await countUsers(h.pg)).toBe(1);

    // 새 설치의 공유 링크 기본값은 꺼짐
    const shared = await h.pg.query<{ value: string }>(
      "SELECT value FROM system_settings WHERE key = 'shared_links_enabled'",
    );
    expect(shared.rows[0]?.value).toBe('false');
  });
});

describe('설치를 마치면 바로 로그인', () => {
  const tokensOf = (r: Awaited<ReturnType<typeof postComplete>>) => r.events.filter((e) => e.session !== undefined);

  it('설치를 마친 응답의 마지막에만 세션이 있고, 그 세션으로 관리자 화면을 쓸 수 있다', async () => {
    const s = await h.start();
    const r = await postComplete(s.url);
    const last = r.events.at(-1)!;
    expect(tokensOf(r)).toEqual([last]);
    expect(last).toMatchObject({ step: 'session', status: 'done', session: { email: ADMIN.email, isAdmin: true } });
    const { accessToken, refreshToken } = last.session!.tokens;
    const me = await getJson(s.url, '/auth/me', accessToken);
    expect(me).toMatchObject({ status: 200, body: { data: { isAdmin: true } } });
    expect((await getJson(s.url, '/admin/users', accessToken)).status).toBe(200);
    expect((await sendJson(s.url, 'POST', '/auth/refresh', { refreshToken })).status).toBe(200);
    // "로그인 상태 유지"가 아닌 보통 로그인이고, 감사 로그에 남는다
    const sessions = await h.pg.query<{ remember: boolean }>('SELECT remember FROM sessions');
    expect(sessions.rows).toEqual([{ remember: false }]);
    const audit = await h.pg.query<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'auth.login'");
    expect(audit.rows[0]?.detail).toContain('설치 마법사');
  });

  it('응답을 저장하지 않게 하고, 토큰은 주소·헤더에 없다', async () => {
    const s = await h.start();
    const res = await fetch(`${s.url}/setup/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-setup-code': SETUP_CODE },
      body: JSON.stringify({ admin: ADMIN, db: DB_INPUT }),
    });
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.text();
    const token = /"accessToken":"([^"]+)"/.exec(body)![1]!;
    expect(res.url).toBe(`${s.url}/setup/complete`);
    res.headers.forEach((value) => expect(value).not.toContain(token));
  });

  it('설치가 끝난 뒤에는 설치 API로 세션을 다시 받을 수 없다 (맞는 설치 코드로도, 서버를 다시 켜도)', async () => {
    const s = await h.start();
    await postComplete(s.url);
    const count = async () => (await h.pg.query('SELECT id FROM sessions')).rows.length;
    expect(await count()).toBe(1);
    const again = await postComplete(s.url);
    expect(again).toMatchObject({ status: 409, events: [], json: { code: 'ALREADY_INSTALLED' } });
    for (const path of ['/setup/verify-code', '/setup/db/test'])
      expect((await sendJson(s.url, 'POST', path, DB_INPUT, { setupCode: SETUP_CODE })).status).toBe(409);
    await s.close();
    const s2 = await h.start();
    const restarted = await postComplete(s2.url);
    expect(restarted).toMatchObject({ status: 409, events: [] });
    expect(JSON.stringify([again.json, restarted.json])).not.toContain('accessToken');
    expect(await count()).toBe(1);
  });

  it('틀린 설치 코드, 실패한 설치, 동시에 온 두 번째 요청에는 세션을 주지 않는다', async () => {
    let failOnce = true;
    const s = await h.start({
      afterInstallStep: (step) => {
        if (step === 'lock_write' && failOnce) {
          failOnce = false;
          throw new Error('simulated failure');
        }
      },
    });
    expect(await postComplete(s.url, undefined, 'WRONG-CODE-0000')).toMatchObject({ status: 403, events: [] });
    const failed = await postComplete(s.url);
    expect(failed.events.some((e) => e.status === 'error')).toBe(true);
    expect(tokensOf(failed)).toEqual([]);
    const both = await Promise.all([postComplete(s.url), postComplete(s.url)]);
    expect(both.flatMap(tokensOf).length).toBeLessThanOrEqual(1);
    expect((await h.pg.query('SELECT id FROM sessions')).rows.length).toBe(both.flatMap(tokensOf).length);
  });
});

describe('단계별 재시도', () => {
  it('관리자를 만든 직후 끊겨도 다시 시도하면 관리자가 하나만 남고 새 입력이 적용된다', async () => {
    let failOnce = true;
    const s = await h.start({
      afterInstallStep: (step) => {
        if (step === 'admin_create' && failOnce) {
          failOnce = false;
          throw new Error('simulated crash after admin_create');
        }
      },
    });
    const first = await postComplete(s.url);
    const err = first.events.find((e) => e.status === 'error');
    expect(err?.step).toBe('admin_create');
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(fs.existsSync(setupStateFile())).toBe(true); // 이어 가기용 기록
    expect(await countUsers(h.pg)).toBe(1);
    expect((await getJson(s.url, '/setup/status')).body.data?.['state']).toBe('setup');

    const retry = await postComplete(s.url, { admin: { ...ADMIN, password: 'Fake-Password-2' }, db: DB_INPUT });
    expect(retry.events.some((e) => e.status === 'error')).toBe(false);
    expect(retry.events.find((e) => e.step === 'db_check' && e.status === 'done')?.message).toContain('이어서');
    expect(await countUsers(h.pg)).toBe(1);
    expect(await login(s.url, ADMIN.email, 'Fake-Password-2')).toBeTruthy();
    expect(await login(s.url, ADMIN.email, ADMIN.password)).toBeNull();
  });

  it('관리자 트랜잭션 중간에 실패하면 아무것도 남지 않고, 다시 시도하면 된다', async () => {
    let failOnce = true;
    const connect = async (): Promise<DbProvider> => {
      const p = pgliteProvider(h.pg);
      await p.connect();
      const wrapTx = (tx: DbProvider): DbProvider => ({
        ...tx,
        query: async (sql, params) => {
          if (failOnce && sql.includes('INSERT INTO admin_pin')) {
            failOnce = false;
            throw new Error('simulated failure inside admin transaction');
          }
          return tx.query(sql, params);
        },
        transaction: (fn) => fn(wrapTx(tx)),
      });
      return { ...p, transaction: (fn) => p.transaction((tx) => fn(wrapTx(tx))) };
    };
    const s = await h.start({ openSetupDb: connect });
    const first = await postComplete(s.url);
    expect(first.events.find((e) => e.status === 'error')?.step).toBe('admin_create');
    expect(await countUsers(h.pg)).toBe(0); // 트랜잭션 되돌림

    const retry = await postComplete(s.url);
    expect(retry.events.some((e) => e.status === 'error')).toBe(false);
    expect(await countUsers(h.pg)).toBe(1);
  });

  it('설정 저장 뒤 끊긴 설치도 (재시작 후) 기존 데이터로 오인하지 않고 이어 간다', async () => {
    let failOnce = true;
    const s1 = await h.start({
      afterInstallStep: (step) => {
        if (step === 'config_save' && failOnce) {
          failOnce = false;
          throw new Error('simulated crash after config_save');
        }
      },
    });
    await postComplete(s1.url);
    expect(fs.existsSync(configFile())).toBe(true);
    expect(fs.existsSync(lockFile())).toBe(false);
    await s1.close();

    // 서버를 다시 켬: 설정 파일에 installedAt이 있지만 같은 설치 시도(installId)라 "복구 필요"가 아님
    const s2 = await h.start();
    expect((await getJson(s2.url, '/setup/status')).body.data?.['state']).toBe('setup');
    const retry = await postComplete(s2.url);
    expect(retry.events.some((e) => e.status === 'error')).toBe(false);
    expect(await countUsers(h.pg)).toBe(1);
    expect(await login(s2.url, ADMIN.email, ADMIN.password)).toBeTruthy();
  });
});

describe('동시 등록 요청', () => {
  it('같은 서버에 두 요청이 동시에 와도 관리자는 하나', async () => {
    const s = await h.start();
    const [a, b] = await Promise.all([
      postComplete(s.url, { admin: ADMIN, db: DB_INPUT }),
      postComplete(s.url, { admin: { ...ADMIN, email: 'second@example.test' }, db: DB_INPUT }),
    ]);
    const results = [a, b];
    const succeeded = results.filter((r) => r.events.some((e) => e.step === 'app_start' && e.status === 'done'));
    const rejected = results.filter((r) => r.status === 409);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(['SETUP_IN_PROGRESS', 'ALREADY_INSTALLED']).toContain(rejected[0]!.json?.['code']);
    expect(await countUsers(h.pg)).toBe(1);
  });

  it('확인과 등록 사이에 다른 설치가 관리자를 만들면 (DB 트랜잭션 안 재확인) 두 번째 관리자를 만들지 않는다', async () => {
    const s = await h.start({
      afterInstallStep: async (step) => {
        if (step === 'db_migrate') {
          // 다른 프로세스(다른 데이터 폴더)가 같은 DB에 먼저 관리자를 만든 상황
          await h.pg.query(
            "INSERT INTO users (email, password_hash, is_admin) VALUES ('other@example.test', 'x', TRUE)",
          );
          await h.pg.query(
            "INSERT INTO system_settings (key, value) VALUES ('install_id', 'other-attempt') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
          );
        }
      },
    });
    const r = await postComplete(s.url);
    const err = r.events.find((e) => e.status === 'error');
    expect(err?.step).toBe('admin_create');
    expect(err?.code).toBe('EXISTING_DATA');
    const admins = await h.pg.query<{ email: string }>('SELECT email FROM users');
    expect(admins.rows.map((x) => x.email)).toEqual(['other@example.test']);
    expect(fs.existsSync(lockFile())).toBe(false);
  });
});

describe('DB 장애를 새 설치와 구분', () => {
  it('설치 중 DB에 닿지 않으면 DB_UNREACHABLE, 비밀번호가 틀리면 DB_AUTH — 아무것도 저장하지 않음', async () => {
    const s = await h.start({ openSetupDb: failingConnect('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:5432') });
    const r = await postComplete(s.url);
    const err = r.events.find((e) => e.status === 'error');
    expect(err).toMatchObject({ step: 'db_connect', code: 'DB_UNREACHABLE' });
    expect(err?.hint).toBeTruthy();
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(fs.existsSync(configFile())).toBe(false);
    await s.close();

    const s2 = await h.start({
      openSetupDb: failingConnect('28P01', 'password authentication failed for user "fs"'),
    });
    const test = await sendJson(s2.url, 'POST', '/setup/db/test', DB_INPUT, { setupCode: SETUP_CODE });
    expect(test.status).toBe(400);
    expect(test.body['code']).toBe('DB_AUTH');
    expect(JSON.stringify(test.body)).not.toContain('fake-password');
  });

  it('설치된 서버가 DB에 못 닿으면 설치 마법사가 아니라 DB 오류를 보여 주고, DB가 돌아오면 저절로 앱 모드가 된다', async () => {
    const s1 = await h.start();
    await postComplete(s1.url);
    await s1.close();

    let dbDown = true;
    const s2 = await h.start({
      connectDb: async () => {
        if (dbDown) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        const p = pgliteProvider(h.pg);
        await p.connect();
        return p;
      },
    });
    const status = await getJson(s2.url, '/setup/status');
    expect(status.body.data).toMatchObject({ installed: true, ready: false, state: 'error' });
    expect((status.body.data?.['error'] as { code: string }).code).toBe('DB_UNREACHABLE');
    const health = await getJson(s2.url, '/health');
    expect(health.status).toBe(200); // 살아 있음 (기존 의미)
    expect(health.body).toMatchObject({ status: 'degraded', mode: 'error', installed: true, ready: false });
    expect((await getJson(s2.url, '/health/ready')).status).toBe(503);
    // 앱 API는 503, 설치 API는 409 (새 관리자 등록 불가)
    expect((await sendJson(s2.url, 'POST', '/auth/login', { email: ADMIN.email, password: ADMIN.password })).status).toBe(503);
    const setup = await postComplete(s2.url, { admin: { ...ADMIN, email: 'new@example.test' }, db: DB_INPUT });
    expect(setup.status).toBe(409);

    dbDown = false;
    await waitFor(() => s2.runtime.currentMode === 'ready');
    expect(await login(s2.url, ADMIN.email, ADMIN.password)).toBeTruthy();
    expect(await countUsers(h.pg)).toBe(1);
  });

  it('앱 모드에서 DB가 끊기면 /health가 degraded·db error로 알린다', async () => {
    const s = await h.start();
    await postComplete(s.url);
    const db = s.runtime.appServices!.db;
    await db.disconnect(); // 연결이 끊긴 상황
    const health = await getJson(s.url, '/health');
    expect(health.body).toMatchObject({ status: 'degraded', mode: 'ready', db: { status: 'error' } });
    expect((await getJson(s.url, '/health/ready')).status).toBe(503);
  });
});

describe('설치 표시 없음 + 기존 데이터 있음', () => {
  it('installed.lock만 사라지면 복구 안내를 보여 주고 새 관리자를 만들지 않는다 — lock을 되돌리면 재시작 없이 이어짐', async () => {
    const s1 = await h.start();
    await postComplete(s1.url);
    await s1.close();
    fs.unlinkSync(lockFile());

    const s2 = await h.start();
    const status = await getJson(s2.url, '/setup/status');
    expect(status.body.data).toMatchObject({ installed: false, state: 'recovery_needed' });
    const recovery = status.body.data?.['recovery'] as { evidence: { kind: string }[]; guide: string[] };
    expect(recovery.evidence.map((e) => e.kind)).toContain('config-installed');
    expect(recovery.guide.join('\n')).toContain('installed.lock');
    expect((await getJson(s2.url, '/health')).body).toMatchObject({ status: 'degraded', mode: 'recovery_needed' });

    const r = await postComplete(s2.url, { admin: { ...ADMIN, email: 'new@example.test' }, db: DB_INPUT });
    expect(r.status).toBe(409);
    expect(r.json?.['code']).toBe('EXISTING_DATA');
    expect(await countUsers(h.pg)).toBe(1);

    // 백업에서 lock을 되돌림 → "다시 확인"(상태 조회)만으로 앱 모드
    fs.writeFileSync(lockFile(), '2026-12-22T00:00:00.000Z');
    await getJson(s2.url, '/setup/status');
    await waitFor(() => s2.runtime.currentMode === 'ready');
    expect(await login(s2.url, ADMIN.email, ADMIN.password)).toBeTruthy();
  });

  it('데이터 폴더가 비어도(lock·설정 모두 없음) 같은 DB에 계정이 있으면 막고 DB를 바꾸지 않는다', async () => {
    const s1 = await h.start();
    await postComplete(s1.url);
    await s1.close();
    const before = await h.pg.query<{ password_hash: string }>('SELECT password_hash FROM users');
    fs.rmSync(h.dataDir, { recursive: true, force: true });

    const s2 = await h.start();
    expect((await getJson(s2.url, '/setup/status')).body.data?.['state']).toBe('setup');
    const test = await sendJson(s2.url, 'POST', '/setup/db/test', DB_INPUT, { setupCode: SETUP_CODE });
    expect(test.status).toBe(409);
    expect(test.body['code']).toBe('EXISTING_DATA');

    const r = await postComplete(s2.url, { admin: { ...ADMIN, email: 'new@example.test' }, db: DB_INPUT });
    const err = r.events.find((e) => e.status === 'error');
    expect(err).toMatchObject({ step: 'db_check', code: 'EXISTING_DATA' });
    const after = await h.pg.query<{ password_hash: string }>('SELECT password_hash FROM users');
    expect(after.rows).toEqual(before.rows);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('기능 모듈 마이그레이션 기록이 있는 DB는 계정이 없어도 기존 데이터로 본다', async () => {
    const s = await h.start();
    await h.pg.exec(`
      CREATE TABLE _migrations (id SERIAL PRIMARY KEY, module TEXT NOT NULL, filename TEXT NOT NULL, applied_at TEXT, UNIQUE (module, filename));
      INSERT INTO _migrations (module, filename) VALUES ('ledger', '001_init.sql');
    `);
    const r = await postComplete(s.url);
    expect(r.events.find((e) => e.status === 'error')).toMatchObject({ step: 'db_check', code: 'EXISTING_DATA' });
  });

  it('예전 위치(실행 폴더)에 영수증이 있고 설치 표시가 없으면 복구 안내', async () => {
    const legacyReceipts = path.join(h.cwd, 'data', 'ledger', 'receipts');
    fs.mkdirSync(legacyReceipts, { recursive: true });
    fs.writeFileSync(path.join(legacyReceipts, 'r1.jpg'), 'fake');
    const s = await h.start();
    const status = await getJson(s.url, '/setup/status');
    expect(status.body.data?.['state']).toBe('recovery_needed');
    const recovery = status.body.data?.['recovery'] as { evidence: { kind: string }[] };
    expect(recovery.evidence.map((e) => e.kind)).toEqual(['legacy-receipts']);
    expect((await postComplete(s.url)).status).toBe(409);
    expect(fs.existsSync(path.join(legacyReceipts, 'r1.jpg'))).toBe(true); // 건드리지 않음
  });

  it('설치 표시는 있는데 설정 파일이 없으면 설치 마법사를 열지 않고 오류로 알린다', async () => {
    const s1 = await h.start();
    await postComplete(s1.url);
    await s1.close();
    fs.unlinkSync(configFile());

    const s2 = await h.start();
    const status = await getJson(s2.url, '/setup/status');
    expect(status.body.data).toMatchObject({ installed: true, ready: false, state: 'error' });
    expect((status.body.data?.['error'] as { code: string }).code).toBe('CONFIG_DB_MISSING');
    expect((await postComplete(s2.url)).status).toBe(409);
  });
});

describe('앱 시작은 한 번만, 끝낼 때 정리', () => {
  it('동시에 여러 번 시작을 요청해도 모듈·스케줄러는 한 번만 올라간다', async () => {
    let loads = 0;
    const s1 = await h.start();
    await postComplete(s1.url);
    await s1.close();

    const s2 = await h.start({
      loadModules: async (services) => {
        loads += 1;
        services.scheduler.register({ name: 'test-task', cronExpr: '0 0 * * *', handler: () => undefined });
      },
    });
    await Promise.all([s2.runtime.startApp(), s2.runtime.startApp(), getJson(s2.url, '/setup/status')]);
    expect(loads).toBe(1);
    expect(s2.runtime.startCount).toBe(1);
    // core-backup = 예약 백업 (단계 12, 기본 켜짐)
    expect(s2.runtime.appServices!.scheduler.list().map((t) => t.name).sort()).toEqual(['core-backup', 'test-task']);

    const scheduler = s2.runtime.appServices!.scheduler;
    await s2.close();
    expect(scheduler.list()).toEqual([]); // 종료 때 비움
  });

  it('완전 초기화 뒤 같은 프로세스에서 설치 화면으로 돌아가고, 다시 설치할 수 있다', async () => {
    const s = await h.start();
    await postComplete(s.url);
    const token = await login(s.url, ADMIN.email, ADMIN.password);
    const reset = await sendJson(s.url, 'POST', '/admin/factory-reset', { pin: ADMIN.pin }, { token: token! });
    expect(reset.status).toBe(200);
    await waitFor(() => s.runtime.currentMode === 'setup');
    expect(fs.existsSync(lockFile())).toBe(false);
    expect((await getJson(s.url, '/setup/status')).body.data).toMatchObject({ installed: false, state: 'setup' });

    const again = await postComplete(s.url, { admin: { ...ADMIN, email: 'fresh@example.test' }, db: DB_INPUT });
    expect(again.events.some((e) => e.status === 'error')).toBe(false);
    expect(await login(s.url, 'fresh@example.test', ADMIN.password)).toBeTruthy();
    expect(s.runtime.startCount).toBe(2);
  });
});
