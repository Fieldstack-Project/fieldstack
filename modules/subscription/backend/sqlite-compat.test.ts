import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import { SubscriptionService } from './service.js';
import { createTestPg, pgliteProvider } from '../../../apps/api/src/test-support/pglite-db';

// ── 구독이 SQLite에서도 PostgreSQL과 같은 결과를 내는지 (단계 5) ─────────
// 같은 시나리오를 SQLite(파일)와 PostgreSQL(PGlite)에서 돌려서, id·시각을 뺀 결과를 비교한다.

const ROOT = path.resolve(__dirname, '..', '..', '..');
const MIGRATIONS = {
  core: path.join(ROOT, 'apps', 'api', 'src', 'migrations', 'core'),
  subscription: path.join(ROOT, 'modules', 'subscription', 'backend', 'migrations'),
};
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';

async function migrate(db: DbProvider): Promise<void> {
  for (const [mod, dir] of Object.entries(MIGRATIONS)) {
    await new FileMigrationRunner(db, mod, dir).run();
  }
}

function strip<T>(value: T): T {
  // id·생성/수정 시각처럼 DB마다 다른 값은 비교에서 뺀다
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) =>
      /^(id|.*Id|createdAt|updatedAt|created_at|updated_at|receiptPath)$/.test(key) && v !== null ? '<x>' : v,
    ),
  ) as T;
}

/**
 * 만든 시각을 정해 준다. 잇달아 만들면 SQLite(1/1000초)에서는 같은 시각이 되고 PostgreSQL(1/1000000초)에서는 아닐 수 있어,
 * 그대로 두면 목록 순서 비교가 가끔 어긋난다.
 */
async function setCreatedAt(db: DbProvider, id: string, at: string): Promise<void> {
  await db.query('UPDATE subscription_services SET created_at = $1 WHERE id = $2', [at, id]);
}

async function subscriptionScenario(db: DbProvider) {
  const svc = new SubscriptionService(db);
  const sub = await svc.create(USER, {
    serviceName: '영상 구독', currentAmount: 13900, currency: 'KRW', billingCycle: 'monthly', billingDay: 5,
    startedAt: '2026-01-05', category: '엔터', tags: ['영상'],
  });
  const yearly = await svc.create(USER, {
    serviceName: '클라우드', currentAmount: 99, currency: 'USD', billingCycle: 'yearly', billingDay: 22, startedAt: '2025-12-22',
  });
  await setCreatedAt(db, sub.id, '2026-12-01T00:00:00.000Z');
  await setCreatedAt(db, yearly.id, '2026-12-01T00:00:00.001Z');
  await svc.addHistoryEvent(USER, sub.id, { eventType: 'price_change', effectiveDate: '2026-06-05', amount: 17000, currency: 'KRW', reason: '인상' });
  await svc.addHistoryEvent(USER, sub.id, { eventType: 'memo', effectiveDate: '2026-07-01', note: '메모' });
  const note = await svc.addNote(sub.id, { content: '가족 공유' });
  const cancelled = await svc.update(USER, sub.id, { isActive: false, cancelledAt: '2026-09-10' });
  const resumed = await svc.update(USER, sub.id, { isActive: true });
  const renamed = await svc.update(USER, yearly.id, { serviceName: '클라우드 2TB' });

  const all = await svc.findAll(USER);
  const history = await svc.getHistory(sub.id);
  const statusHistory = await svc.getStatusHistory(sub.id);
  const notes = await svc.getNotes(sub.id);
  const summary = await svc.getSummary(USER);
  const cumulativeOk = (await svc.getCumulative(USER, sub.id)) !== undefined;
  // 단계 14: 가격 변경·일시 중지를 반영한 누적 (2026-12-24 기준 — 재개는 실제 오늘이라 그 뒤 결제는 아직 없음)
  const cum = await svc.getCumulative(USER, sub.id, new Date('2026-12-24T03:00:00Z'));
  const cumulative = cum && { totalPaid: cum.totalPaid, expectedCount: cum.expectedCount, periods: cum.periods.map((p) => [p.amount, p.paymentCount]) };
  const dueToday = await svc.findDueToday();
  // 미리 적어 둔 가격·해지가 그날 반영되는 것
  const ahead = await svc.create(USER, { serviceName: '앞날', currentAmount: 5, currency: 'USD', billingCycle: 'monthly', billingDay: 5, startedAt: '2026-01-05' });
  await svc.addHistoryEvent(USER, ahead.id, { eventType: 'price_change', effectiveDate: '2099-03-01', amount: 7.5, currency: 'EUR' });
  await svc.addHistoryEvent(USER, ahead.id, { eventType: 'cancelled', effectiveDate: '2099-03-02' });
  const arrived = [];
  for (const at of ['2099-02-01', '2099-03-01', '2099-03-03']) {
    const changed = await svc.applyArrived(new Date(`${at}T03:00:00Z`));
    const s = await svc.findById(USER, ahead.id);
    arrived.push([changed, s?.currentAmount, s?.currency, s?.isActive, s?.cancelledAt]);
  }
  await svc.delete(USER, ahead.id);
  await svc.advanceNextPaymentDate(sub.id);
  const advanced = await svc.findById(USER, sub.id);
  const deletedNote = await svc.deleteNote(sub.id, note.id);
  const otherCannotSee = await svc.findById(OTHER, sub.id);
  const deleted = await svc.delete(USER, yearly.id);

  return {
    sub,
    cancelled: { isActive: cancelled?.isActive, cancelledAt: cancelled?.cancelledAt },
    resumed: { isActive: resumed?.isActive },
    renamed: renamed?.serviceName,
    all,
    history,
    statusHistory: statusHistory.map((s) => ({ ...s, changedAt: s.status === 'cancelled' ? s.changedAt : '<today>' })),
    notes,
    summary,
    cumulativeOk,
    cumulative,
    dueTodayIsArray: Array.isArray(dueToday),
    arrived,
    advancedType: typeof advanced?.nextPaymentDate,
    deletedNote,
    otherCannotSee,
    deleted,
  };
}

let tmp: string;
const backends: { name: string; db: DbProvider; close(): Promise<void> }[] = [];
const results: Record<string, Awaited<ReturnType<typeof subscriptionScenario>>> = {};

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-sqlite-subscription-'));
  const sqlite = new SqliteProvider({ connectionString: path.join(tmp, 'sqlite', 'db', 'fieldstack.db') });
  await sqlite.connect();
  const pg = await createTestPg();
  const pgDb = pgliteProvider(pg);
  await pgDb.connect();
  backends.push({ name: 'sqlite', db: sqlite, close: () => sqlite.disconnect() });
  backends.push({ name: 'postgres', db: pgDb, close: () => pg.close() });
  for (const b of backends) {
    await migrate(b.db);
    await migrate(b.db); // 두 번 돌려도 문제 없음 (이미 적용된 것은 건너뜀)
    results[b.name] = await subscriptionScenario(b.db);
  }
}, 60_000);

afterAll(async () => {
  for (const b of backends) await b.close().catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('SQLite에서 구독', () => {
  it('Core·구독 마이그레이션이 SQLite에서 끝까지 적용된다', async () => {
    const rows = await backends[0]!.db.query<{ module: string; n: number }>(
      'SELECT module, COUNT(*) AS n FROM _migrations GROUP BY module ORDER BY module',
    );
    expect(rows).toEqual([
      { module: 'core', n: fs.readdirSync(MIGRATIONS.core).filter((f) => f.endsWith('.sql')).length },
      { module: 'subscription', n: 7 },
    ]);
  });

  it('결과가 PostgreSQL과 같다', () => {
    const sqlite = results['sqlite']!;
    expect(strip(sqlite)).toEqual(strip(results['postgres']));
    expect(sqlite.sub.isActive).toBe(true);
    expect(sqlite.arrived).toEqual([[0, 5, 'USD', true, null], [1, 7.5, 'EUR', true, null], [1, 7.5, 'EUR', false, '2099-03-02']]);
    expect(sqlite.cancelled).toEqual({ isActive: false, cancelledAt: '2026-09-10' });
    expect(sqlite.resumed).toEqual({ isActive: true });
    // 1~5월 13,900 × 5 + 6~9월 17,000 × 4 (9월 10일 해지 → 10·11·12월 결제 없음)
    expect(sqlite.cumulative).toEqual({ totalPaid: 13900 * 5 + 17000 * 4, expectedCount: 9, periods: [[13900, 5], [17000, 4]] });
    expect(sqlite.history.length).toBeGreaterThanOrEqual(2);
    expect(sqlite.notes.map((n) => n.content)).toEqual(['가족 공유']);
    expect(sqlite.otherCannotSee).toBeNull();
    expect(sqlite.deleted).toBe(true);
  });

  it('같은 시각에 만든 구독도 두 DB 에서 늘 같은 순서(id)로 나온다', async () => {
    for (const { name, db } of backends) {
      const svc = new SubscriptionService(db);
      const ids: string[] = [];
      for (let i = 0; i < 6; i++) {
        const s = await svc.create(OTHER, {
          serviceName: `구독 ${i}`, currentAmount: 1000, currency: 'KRW', billingCycle: 'monthly', billingDay: 1, startedAt: '2026-01-01',
        });
        await setCreatedAt(db, s.id, '2026-12-01T00:00:00.000Z');
        ids.push(s.id);
      }
      expect((await svc.findAll(OTHER)).map((s) => s.id), name).toEqual([...ids].sort());
    }
  });
});
