import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import { NotificationService } from '../../../apps/api/src/notifications/service';
import { registerCoreEvents } from '../../../apps/api/src/notifications/core-events';
import { PAYMENT_DUE_EVENT, registerPaymentDueEvent, remindUpcomingPayments } from './reminders.js';
import { SubscriptionService } from './service.js';

// ── 구독 결제 예정 알림 (단계 13) ──────────────────────────────────
// 결제일 3일 전 ~ 당일 구독만, 같은 결제는 한 번만, 끈 사용자에게는 안 감, 가계부에는 아무것도 안 씀.

const ROOT = path.resolve(__dirname, '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';

let dir: string;
let db: DbProvider;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-sub-remind-'));
  db = new SqliteProvider({ connectionString: path.join(dir, 'test.db') });
  await db.connect();
  await new FileMigrationRunner(db, 'core', path.join(ROOT, 'apps', 'api', 'src', 'migrations', 'core')).run();
  await new FileMigrationRunner(db, 'subscription', path.join(ROOT, 'modules', 'subscription', 'backend', 'migrations')).run();
  for (const [id, email] of [[USER, 'u@example.test'], [OTHER, 'o@example.test']] as const) {
    await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [id, email, 'x']);
  }
});

afterAll(async () => {
  await db.disconnect();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('구독 결제 예정 알림', () => {
  it('3일 안 결제만 한 번씩 알리고, 끈 사용자는 빠짐', async () => {
    const svc = new SubscriptionService(db);
    const n = new NotificationService(db);
    registerCoreEvents(n);
    registerPaymentDueEvent(n);

    const now = new Date(2026, 11, 23, 9, 0, 0); // 2026-12-23 (서버 시간)
    const soon = await svc.create(USER, { serviceName: '영상 구독', currentAmount: 13900, currency: 'KRW', billingCycle: 'monthly', billingDay: 25, startedAt: '2026-01-25' });
    await svc.create(USER, { serviceName: '먼 구독', currentAmount: 5, currency: 'USD', billingCycle: 'monthly', billingDay: 10, startedAt: '2026-01-10' });
    await svc.create(OTHER, { serviceName: '음악', currentAmount: 9.99, currency: 'USD', billingCycle: 'monthly', billingDay: 24, startedAt: '2026-01-24' });
    // 다음 결제일은 만든 날 기준으로 계산되므로 시험 날짜에 맞춘다
    await db.query('UPDATE subscription_services SET next_payment_date = $1 WHERE service_name = $2', ['2026-12-25', '영상 구독']);
    await db.query('UPDATE subscription_services SET next_payment_date = $1 WHERE service_name = $2', ['2027-01-10', '먼 구독']);
    await db.query('UPDATE subscription_services SET next_payment_date = $1 WHERE service_name = $2', ['2026-12-24', '음악']);
    await n.setPrefs(OTHER, [{ event: PAYMENT_DUE_EVENT, enabled: false }]);

    const ledgerBefore = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'ledger_%'");
    expect(await remindUpcomingPayments(svc, n, now)).toBe(1);
    expect(await remindUpcomingPayments(svc, n, now)).toBe(0);

    const items = await n.list(USER);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ event: PAYMENT_DUE_EVENT, link: '#subscription', source: 'subscription' });
    expect(items[0]!.title).toBe('영상 구독 결제 예정 — 2일 뒤 (2026-12-25)');
    expect(items[0]!.body).toContain('₩13,900');
    expect(items[0]!.body).toContain('가계부에 지출로 기록하지 않았습니다');
    expect(await n.list(OTHER)).toHaveLength(0);
    // 가계부 표는 건드리지 않음 (이 시험 DB 에는 가계부 표 자체가 없음)
    expect(await db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'ledger_%'")).toEqual(ledgerBefore);

    // 다음 달 결제일이 되면 다시 한 번 (결제일이 바뀌면 다른 알림)
    await db.query('UPDATE subscription_services SET next_payment_date = $1 WHERE id = $2', ['2027-01-25', soon.id]);
    expect(await remindUpcomingPayments(svc, n, new Date(2027, 0, 25, 9))).toBe(1);
    expect((await n.list(USER))[0]!.title).toContain('오늘');
  });
  it('"오늘"은 사용자 시간대 기준 (서버 시간대와 상관없이)', async () => {
    const tz: Record<string, string> = { [USER]: 'Asia/Seoul', [OTHER]: 'America/Los_Angeles' };
    const svc = new SubscriptionService(db, async (id) => tz[id] ?? null);
    for (const user of [USER, OTHER]) {
      await svc.create(user, { serviceName: '시간대 시험', currentAmount: 1000, currency: 'KRW', billingCycle: 'monthly', billingDay: 25, startedAt: '2026-01-25' });
    }
    await db.query('UPDATE subscription_services SET next_payment_date = $1 WHERE service_name = $2', ['2026-12-25', '시간대 시험']);
    // 2026-12-24 16:30 UTC = 서울 12-25 01:30 (결제 당일), 로스앤젤레스 12-24 08:30 (하루 전)
    const now = new Date(Date.UTC(2026, 11, 24, 16, 30));
    const up = (await svc.findUpcoming(3, now)).filter((s) => s.serviceName === '시간대 시험');
    const byUser = Object.fromEntries(up.map((s) => [s.userId, s]));
    expect(byUser[USER]).toMatchObject({ daysLeft: 0, userToday: '2026-12-25' });
    expect(byUser[OTHER]).toMatchObject({ daysLeft: 1, userToday: '2026-12-24' });
  });
});
