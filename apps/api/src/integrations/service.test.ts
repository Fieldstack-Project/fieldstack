import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { createTestPg, pgliteProvider } from '../test-support/pglite-db';
import { SecretBox, keyHint } from './secret-box';
import { IntegrationBlockedError, IntegrationService, redactSecrets, type IntegrationDefinition } from './service';

// ── 외부 API 연동 관리 (단계 10) ────────────────────────────────
// 같은 시나리오를 SQLite와 PostgreSQL(PGlite)에서 돌려 결과가 같은지 본다.
// 한도·멈춤은 그 연동만 막고, 키는 암호문으로만 저장되며, 기록·로그에 키가 남지 않는다.

const CORE_MIGRATIONS = path.join(__dirname, '..', 'migrations', 'core');
const FAKE_KEY = 'fake-api-key-ABCDEFGH-1234';

let tmp: string;
const backends: { name: string; db: DbProvider; close: () => Promise<void> }[] = [];

beforeAll(async () => {
  const { FileMigrationRunner, SqliteProvider } = await import('@fieldstack/core');
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-integrations-'));
  const sqlite = new SqliteProvider({ connectionString: path.join(tmp, 'db', 'fieldstack.db') });
  await sqlite.connect();
  const pg = await createTestPg();
  const pgDb = pgliteProvider(pg);
  await pgDb.connect();
  backends.push({ name: 'sqlite', db: sqlite, close: () => sqlite.disconnect() });
  backends.push({ name: 'postgres', db: pgDb, close: async () => { await pgDb.disconnect(); await pg.close(); } });
  for (const b of backends) await new FileMigrationRunner(b.db, 'core', CORE_MIGRATIONS).run();
});

afterAll(async () => {
  for (const b of backends) await b.close().catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function service(db: DbProvider, name: string, clock: { now: Date }): IntegrationService {
  const box = new SecretBox({ env: {}, keyFile: path.join(tmp, name, 'secret.key') });
  return new IntegrationService(db, box, () => clock.now);
}

const KEYED: IntegrationDefinition = {
  id: 'keyed-api',
  name: '시험용 키 API',
  description: '시험',
  usedBy: '시험',
  keyMode: 'required',
};
const FREE: IntegrationDefinition = { id: 'free-api', name: '시험용 무료 API', description: '', usedBy: '', keyMode: 'none' };

async function scenario(db: DbProvider, name: string) {
  const clock = { now: new Date('2026-12-23T10:00:00Z') };
  const svc = service(db, name, clock);
  svc.register(KEYED);
  svc.register(FREE);
  const out: Record<string, unknown> = {};

  // 키 없음 → 보내지 않음
  const sent: string[] = [];
  const err1 = await svc.call('keyed-api', async () => sent.push('x')).catch((e: unknown) => e);
  out['noKey'] = (err1 as IntegrationBlockedError).code;

  // 키 저장 → 암호문만, 화면 모양은 끝 4자리
  await svc.setKey('keyed-api', FAKE_KEY);
  const raw = await db.query<{ key_ciphertext: string; key_hint: string }>('SELECT key_ciphertext, key_hint FROM integrations WHERE id = $1', ['keyed-api']);
  out['cipherHasKey'] = raw[0]!.key_ciphertext.includes(FAKE_KEY);
  out['hint'] = raw[0]!.key_hint;

  // 한도 2회/하루
  await svc.update('keyed-api', { limit: 2, period: 'day' });
  const seenKeys: (string | null)[] = [];
  await svc.call('keyed-api', async (ctx) => { seenKeys.push(ctx.key); });
  await svc.call('keyed-api', async (ctx) => { seenKeys.push(ctx.key); });
  const err2 = await svc.call('keyed-api', async () => sent.push('y')).catch((e: unknown) => e);
  out['seenKeyOk'] = seenKeys.every((k) => k === FAKE_KEY);
  out['overLimit'] = (err2 as IntegrationBlockedError).code;
  out['sentWhenBlocked'] = sent.length;

  // 다른 연동은 그대로
  out['freeWorks'] = await svc.call('free-api', async () => 'ok');

  const limited = await svc.status('keyed-api');
  out['limitedState'] = limited.state;
  out['usage'] = limited.usage;

  // 다음 날 → 다시 됨 (UTC 날짜 기준)
  clock.now = new Date('2026-12-24T00:00:01Z');
  await svc.call('keyed-api', async () => undefined);
  out['nextDay'] = (await svc.status('keyed-api')).usage;

  // 한 달 기준으로 바꾸면 이번 달 합계(2+1=3)가 한도 2를 넘었으므로 막힘
  await svc.update('keyed-api', { period: 'month' });
  out['monthBlocked'] = ((await svc.call('keyed-api', async () => undefined).catch((e: unknown) => e)) as IntegrationBlockedError).code;
  await svc.update('keyed-api', { limit: null });
  await svc.call('keyed-api', async () => undefined);
  out['unlimited'] = (await svc.status('keyed-api')).limit;

  // 실패: 기록에는 키를 가린 메시지
  const failure = await svc
    .call('keyed-api', async (ctx) => {
      throw new Error(`HTTP 401 for https://api.example.test/v1?api_key=${ctx.key ?? ''}&q=1`);
    })
    .catch((e: unknown) => e);
  out['rethrown'] = failure instanceof Error && !(failure instanceof IntegrationBlockedError);
  const afterFail = await svc.status('keyed-api');
  out['failState'] = afterFail.state;
  out['lastErrorHasKey'] = (afterFail.lastError ?? '').includes(FAKE_KEY);
  out['lastError'] = afterFail.lastError;

  // 멈춤 → 그 연동만
  await svc.update('keyed-api', { paused: true });
  out['paused'] = ((await svc.call('keyed-api', async () => undefined).catch((e: unknown) => e)) as IntegrationBlockedError).code;
  out['freeStillWorks'] = await svc.call('free-api', async () => 'ok');
  await svc.update('keyed-api', { paused: false });

  // 키 지우기
  await svc.setKey('keyed-api', null);
  out['afterClear'] = (await svc.status('keyed-api')).key;

  // 상태 응답 전체에 키가 없음
  out['listHasKey'] = JSON.stringify(await svc.list()).includes(FAKE_KEY);
  return out;
}

describe('외부 API 연동 관리 — SQLite·PostgreSQL 같은 결과', () => {
  it('키 없음·한도·멈춤은 그 연동만 막고, 날짜(UTC)·기간별로 센다', async () => {
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); }),
    );
    const results: Record<string, Record<string, unknown>> = {};
    try {
      for (const b of backends) results[b.name] = await scenario(b.db, b.name);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const sqlite = results['sqlite']!;
    expect(sqlite['noKey']).toBe('INTEGRATION_KEY_MISSING');
    expect(sqlite['cipherHasKey']).toBe(false);
    expect(sqlite['hint']).toBe('••••1234');
    expect(sqlite['seenKeyOk']).toBe(true);
    expect(sqlite['overLimit']).toBe('INTEGRATION_LIMIT');
    expect(sqlite['sentWhenBlocked']).toBe(0);
    expect(sqlite['freeWorks']).toBe('ok');
    expect(sqlite['limitedState']).toBe('limited');
    expect(sqlite['usage']).toEqual({ periodStart: '2026-12-23', requests: 2, failures: 0, blocked: 2, today: 2 });
    expect(sqlite['nextDay']).toMatchObject({ periodStart: '2026-12-24', requests: 1, today: 1 });
    expect(sqlite['monthBlocked']).toBe('INTEGRATION_LIMIT');
    expect(sqlite['unlimited']).toEqual({ count: null, period: 'month', isDefault: false });
    expect(sqlite['rethrown']).toBe(true);
    expect(sqlite['failState']).toBe('error');
    expect(sqlite['lastErrorHasKey']).toBe(false);
    expect(String(sqlite['lastError'])).toContain('api_key=***');
    expect(sqlite['paused']).toBe('INTEGRATION_PAUSED');
    expect(sqlite['freeStillWorks']).toBe('ok');
    expect(sqlite['afterClear']).toMatchObject({ set: false, hint: null });
    expect(sqlite['listHasKey']).toBe(false);
    // 두 DB 결과가 같다
    expect(results['postgres']).toEqual(sqlite);
    // 로그에도 키 값이 없다
    expect(logs.join('\n')).not.toContain(FAKE_KEY);
    expect(logs.join('\n')).toContain('API 키를 바꿈');
  });

  it('암호화 키가 바뀌면 저장된 키를 못 읽는다고 알리고 보내지 않는다', async () => {
    const db = backends[0]!.db;
    const clock = { now: new Date('2026-12-23T10:00:00Z') };
    const a = new IntegrationService(db, new SecretBox({ env: { FIELDSTACK_SECRET_KEY: 'first-fake-secret' }, keyFile: path.join(tmp, 'x.key') }), () => clock.now);
    a.register({ ...KEYED, id: 'rotated' });
    await a.setKey('rotated', FAKE_KEY);
    const b = new IntegrationService(db, new SecretBox({ env: { FIELDSTACK_SECRET_KEY: 'second-fake-secret' }, keyFile: path.join(tmp, 'x.key') }), () => clock.now);
    b.register({ ...KEYED, id: 'rotated' });
    expect((await b.status('rotated')).state).toBe('key_unreadable');
    let called = false;
    const err = await b.call('rotated', async () => { called = true; }).catch((e: unknown) => e);
    expect((err as IntegrationBlockedError).code).toBe('INTEGRATION_KEY_UNREADABLE');
    expect(called).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'x.key'))).toBe(false); // 환경변수 키를 쓰면 파일을 만들지 않음
  });

  it('키 파일은 처음 저장할 때 만들어지고(0600), 키 모양은 끝자리만', () => {
    const file = path.join(tmp, 'box', 'secret.key');
    const box = new SecretBox({ env: {}, keyFile: file });
    expect(box.source).toBe('none');
    const ct = box.encrypt('hello-secret');
    expect(box.source).toBe('file');
    expect(box.decrypt(ct)).toBe('hello-secret');
    expect(box.decrypt(ct.replace(/.$/, ct.endsWith('A') ? 'B' : 'A'))).toBeNull();
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(keyHint('abcdefghijkl1234')).toBe('••••1234');
    expect(keyHint('abc')).toBe('••••');
  });

  it('오류 메시지에서 키·URL 비밀번호·토큰 쿼리를 지운다', () => {
    const msg = redactSecrets('fail postgres://u:pw-secret@h/db https://x.test/a?token=tok123&ok=1 raw fake-api-key-ABCDEFGH-1234', [FAKE_KEY]);
    expect(msg).not.toContain('pw-secret');
    expect(msg).not.toContain('tok123');
    expect(msg).not.toContain(FAKE_KEY);
    expect(msg).toContain('ok=1');
  });
});
