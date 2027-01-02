import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileMigrationRunner, SqliteProvider } from '@fieldstack/core';

import { occurrences } from './schedule.js';
import { SubscriptionService } from './service.js';
import type { CreateSubscriptionDto } from '../types/index.js';

// 구독 서비스 규칙 (SQLite). "오늘"은 서울 시각 2026-12-15 낮으로 고정한다.

const ROOT = path.resolve(__dirname, '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const NOW = new Date('2026-12-15T03:00:00Z');

let tmp: string;
let db: SqliteProvider;
let svc: SubscriptionService;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-subscription-service-'));
  db = new SqliteProvider({ connectionString: path.join(tmp, 'fieldstack.db') });
  await db.connect();
  await new FileMigrationRunner(db, 'core', path.join(ROOT, 'apps', 'api', 'src', 'migrations', 'core')).run();
  await new FileMigrationRunner(db, 'subscription', path.join(ROOT, 'modules', 'subscription', 'backend', 'migrations')).run();
  svc = new SubscriptionService(db, async () => 'Asia/Seoul');
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(async () => {
  vi.useRealTimers();
  await db.query('DELETE FROM subscription_services');
});

afterAll(async () => {
  await db.disconnect();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function dto(over: Partial<CreateSubscriptionDto> = {}): CreateSubscriptionDto {
  return { serviceName: '클라우드', currentAmount: 119000, currency: 'KRW', billingCycle: 'yearly', billingDay: 10, startedAt: '2026-03-10', ...over };
}

describe('연 결제의 다음 결제일', () => {
  it('등록한 달이 아니라 시작한 달을 기준으로 잡는다', async () => {
    const sub = await svc.create(USER, dto());
    expect(sub.nextPaymentDate).toBe('2027-03-10');

    // 달력·누적도 시작한 달에 결제된 것으로
    const due = occurrences(await svc.scheduleInput(sub), '2026-01-01', '2028-12-31').map((o) => o.dueDate);
    expect(due).toEqual(['2026-03-10', '2027-03-10', '2028-03-10']);
  });

  it('이름만 고치면(수정 창은 결제일·주기도 함께 보낸다) 다음 결제일이 움직이지 않는다', async () => {
    const sub = await svc.create(USER, dto());
    vi.setSystemTime(new Date('2027-07-20T03:00:00Z'));
    const edited = await svc.update(USER, sub.id, { serviceName: '클라우드 2TB', billingDay: 10, billingCycle: 'yearly' });
    expect(edited?.nextPaymentDate).toBe('2027-03-10');
  });

  it('결제일을 바꾸거나 껐다 켜도 시작한 달 그대로다', async () => {
    const sub = await svc.create(USER, dto());
    expect((await svc.update(USER, sub.id, { billingDay: 25 }))?.nextPaymentDate).toBe('2027-03-25');
    await svc.update(USER, sub.id, { isActive: false });
    expect((await svc.update(USER, sub.id, { isActive: true }))?.nextPaymentDate).toBe('2027-03-25');
  });

  it('월 결제로 잘못 넣은 것을 연 결제로 고치면 시작한 달로 간다', async () => {
    const sub = await svc.create(USER, dto({ billingCycle: 'monthly' }));
    expect(sub.nextPaymentDate).toBe('2027-01-10');
    expect((await svc.update(USER, sub.id, { billingCycle: 'yearly' }))?.nextPaymentDate).toBe('2027-03-10');
  });

  it('2월 29일에 시작한 연 결제는 평년에는 28일', async () => {
    const sub = await svc.create(USER, dto({ startedAt: '2024-02-29', billingDay: 29 }));
    expect(sub.nextPaymentDate).toBe('2027-02-28');
  });
});

describe('새 구독의 다음 결제일', () => {
  it('아직 시작하지 않은 구독은 시작일부터 처음 오는 결제일', async () => {
    const sub = await svc.create(USER, dto({ billingCycle: 'monthly', billingDay: 20, startedAt: '2027-02-05' }));
    expect(sub.nextPaymentDate).toBe('2027-02-20');
  });

  it('"오늘"은 서버가 아니라 사용자(청구) 시간대로 본다', async () => {
    // 서울은 벌써 16일, 로스앤젤레스는 아직 15일
    vi.setSystemTime(new Date('2026-12-15T16:00:00Z'));
    const seoul = await svc.create(USER, dto({ billingCycle: 'monthly', billingDay: 16, startedAt: undefined }));
    expect([seoul.startedAt, seoul.nextPaymentDate]).toEqual(['2026-12-16', '2027-01-16']);
    const la = await svc.create(USER, dto({ billingCycle: 'monthly', billingDay: 16, startedAt: undefined, billingTimezone: 'America/Los_Angeles' }));
    expect([la.startedAt, la.nextPaymentDate]).toEqual(['2026-12-15', '2026-12-16']);

    const off = await svc.update(USER, seoul.id, { isActive: false });
    expect(off?.isActive).toBe(false);
    expect((await svc.getStatusHistory(seoul.id)).map((h) => h.changedAt)).toEqual(['2026-12-16', '2026-12-16']);
  });
});

describe('가격 이력과 지금 금액', () => {
  const price = (effectiveDate: string, amount: number) => ({ eventType: 'price_change' as const, effectiveDate, amount, currency: 'KRW' as const });
  const current = async (id: string) => (await svc.findById(USER, id))?.currentAmount;

  it('지난 가격을 뒤늦게 적어도 지금 금액은 그대로다', async () => {
    const sub = await svc.create(USER, dto({ currentAmount: 10000 }));
    await svc.addHistoryEvent(USER, sub.id, price('2026-09-01', 17000));
    expect(await current(sub.id)).toBe(17000);
    await svc.addHistoryEvent(USER, sub.id, price('2026-06-01', 13000));
    expect(await current(sub.id)).toBe(17000);
  });

  it('마지막 가격 기록을 지우면 바로 앞 가격으로 돌아가고, 지난 기록을 지우면 그대로다', async () => {
    const sub = await svc.create(USER, dto({ currentAmount: 10000 }));
    const mid = await svc.addHistoryEvent(USER, sub.id, price('2026-06-01', 13000));
    const last = await svc.addHistoryEvent(USER, sub.id, price('2026-09-01', 17000));
    await svc.deleteHistoryEvent(USER, sub.id, mid.id);
    expect(await current(sub.id)).toBe(17000);
    await svc.deleteHistoryEvent(USER, sub.id, last.id);
    expect(await current(sub.id)).toBe(10000);
  });
});
