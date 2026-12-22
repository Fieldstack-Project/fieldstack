import fs from 'node:fs';
import path from 'node:path';

import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestPg, pgliteProvider, type TestDb } from '../test-support/pglite-db';
import { AttemptLimiter, type AttemptCheck } from './attempt-limiter';

// 시도 제한 규칙: 연속 5번 실패 → 1분, 그 뒤 실패마다 5분 → 15분 → 1시간, 성공하면 초기화, DB에 남아 재시작 뒤에도 유지.

const MIGRATION = path.join(__dirname, '..', 'migrations', 'core', '009_auth_attempts.sql');
const MIN = 60_000;

let pg: PGlite;
let db: TestDb;
let now: number;
const clock = () => now;

beforeEach(async () => {
  pg = await createTestPg();
  db = pgliteProvider(pg);
  await db.connect();
  await db.query(fs.readFileSync(MIGRATION, 'utf-8'));
  now = 1_000_000_000_000;
});

afterEach(async () => {
  await pg.close();
});

const fail = async (): Promise<AttemptCheck<boolean>> => ({ kind: 'failure' });
const ok = async (): Promise<AttemptCheck<boolean>> => ({ kind: 'success', value: true });

async function failTimes(limiter: AttemptLimiter, n: number, ip = '10.0.0.1', target = 'admin_pin') {
  const results = [];
  for (let i = 0; i < n; i++) results.push(await limiter.run('admin_pin', ip, target, fail));
  return results;
}

describe('AttemptLimiter', () => {
  it('연속 5번 틀리면 1분 잠그고, 잠금 중에는 맞는 값도 확인하지 않는다', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    const results = await failTimes(limiter, 5);
    expect(results.slice(0, 4).every((r) => r.status === 'failure' && !r.lockedForSeconds)).toBe(true);
    expect(results[4]).toEqual({ status: 'failure', lockedForSeconds: 60 });

    const check = vi.fn(ok);
    now += 30_000;
    const locked = await limiter.run('admin_pin', '10.0.0.1', 'admin_pin', check);
    expect(locked).toEqual({ status: 'locked', retryAfterSeconds: 30 });
    expect(check).not.toHaveBeenCalled();
  });

  it('잠금이 풀린 뒤 또 틀리면 5분 → 15분 → 1시간 → 1시간으로 늘어난다', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    await failTimes(limiter, 5);
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      now += 61 * MIN; // 잠금이 풀릴 만큼 기다림
      const r = await limiter.run('admin_pin', '10.0.0.1', 'admin_pin', fail);
      expect(r.status).toBe('failure');
      waits.push(r.status === 'failure' ? (r.lockedForSeconds ?? 0) : 0);
    }
    expect(waits).toEqual([5 * 60, 15 * 60, 60 * 60, 60 * 60]);
  });

  it('맞으면 기록을 지운다 (다시 5번 틀려야 잠김)', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    await failTimes(limiter, 4);
    expect((await limiter.run('admin_pin', '10.0.0.1', 'admin_pin', ok)).status).toBe('success');
    const rows = await pg.query('SELECT * FROM auth_attempts');
    expect(rows.rows).toHaveLength(0);
    const again = await failTimes(limiter, 4);
    expect(again.every((r) => r.status === 'failure' && !r.lockedForSeconds)).toBe(true);
  });

  it('잠금 단계도 성공하면 처음으로 돌아간다', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    await failTimes(limiter, 5);
    now += 2 * MIN;
    await limiter.run('admin_pin', '10.0.0.1', 'admin_pin', ok);
    const r = await failTimes(limiter, 1);
    expect(r[0]).toEqual({ status: 'failure' });
  });

  it('서버를 다시 켜도(새 limiter, 같은 DB) 잠금이 유지된다', async () => {
    await failTimes(new AttemptLimiter(db, { now: clock }), 5);
    const restarted = new AttemptLimiter(db, { now: clock });
    const r = await restarted.run('admin_pin', '10.0.0.1', 'admin_pin', ok);
    expect(r.status).toBe('locked');
  });

  it('IP와 대상을 따로 센다: 다른 IP여도 같은 대상이면 잠기고, 같은 IP면 다른 대상도 잠긴다', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    for (let i = 0; i < 5; i++) await limiter.run('login', `10.0.0.${i + 1}`, 'owner@example.test', fail);
    expect((await limiter.run('login', '10.0.0.99', 'owner@example.test', ok)).status).toBe('locked');
    expect((await limiter.run('login', '10.0.0.99', 'other@example.test', ok)).status).toBe('success');

    for (let i = 0; i < 5; i++) await limiter.run('login', '10.9.9.9', `user${i}@example.test`, fail);
    expect((await limiter.run('login', '10.9.9.9', 'fresh@example.test', ok)).status).toBe('locked');
  });

  it('이메일 대상은 대소문자를 무시하고, DB에는 해시로만 남는다', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    for (let i = 0; i < 5; i++) await limiter.run('login', `10.0.1.${i}`, i % 2 ? 'Owner@Example.test' : 'owner@example.test', fail);
    expect((await limiter.run('login', '10.0.2.1', 'OWNER@example.test', ok)).status).toBe('locked');
    const rows = await pg.query<{ subject: string }>('SELECT subject FROM auth_attempts');
    expect(JSON.stringify(rows.rows)).not.toContain('example.test');
  });

  it('24시간 동안 실패가 없으면 처음 상태로 돌아간다', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    await failTimes(limiter, 5);
    now += 25 * 60 * MIN;
    const r = await failTimes(limiter, 1);
    expect(r[0]).toEqual({ status: 'failure' });
  });

  it('한꺼번에 많이 보내도 잠기기 전까지 5번만 확인한다', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    const check = vi.fn(fail);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => limiter.run('admin_pin', '10.0.0.1', 'admin_pin', check)),
    );
    expect(check).toHaveBeenCalledTimes(5);
    expect(results.filter((r) => r.status === 'locked')).toHaveLength(15);
  });

  it('neutral(예: DB 오류로 판단 못 함)은 세지 않는다', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    for (let i = 0; i < 10; i++) {
      await limiter.run('login', '10.0.0.1', 'a@example.test', async () => ({ kind: 'neutral', value: false }));
    }
    expect((await limiter.run('login', '10.0.0.1', 'a@example.test', ok)).status).toBe('success');
  });

  it('check가 던진 오류는 그대로 전하고 다음 요청은 계속 처리한다', async () => {
    const limiter = new AttemptLimiter(db, { now: clock });
    await expect(
      limiter.run('admin_pin', '10.0.0.1', 'admin_pin', async () => {
        throw new Error('db down');
      }),
    ).rejects.toThrow('db down');
    expect((await limiter.run('admin_pin', '10.0.0.1', 'admin_pin', ok)).status).toBe('success');
  });
});
