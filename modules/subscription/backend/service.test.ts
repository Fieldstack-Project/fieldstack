import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileMigrationRunner, SqliteProvider } from '@fieldstack/core';

import { occurrences } from './schedule.js';
import { SubscriptionService } from './service.js';
import { updateSubscriptionSchema } from './validation.js';
import { editRequestBody } from '../frontend/editRequest.js';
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

/** 히스토리에 적기. DB 의 만든 시각은 진짜 시계라, 시험의 "오늘"에 적은 것으로 맞춘다 */
async function addToday(id: string, event: Parameters<SubscriptionService['addHistoryEvent']>[2]) {
  const added = await svc.addHistoryEvent(USER, id, event);
  await db.query('UPDATE subscription_price_history SET created_at = $1 WHERE id = $2', [new Date().toISOString(), added.id]);
  return added;
}

describe('히스토리의 해지·재개와 구독 상태', () => {
  const monthly = () => svc.create(USER, dto({ billingCycle: 'monthly' }));
  const state = async (id: string) => {
    const s = await svc.findById(USER, id);
    return [s?.isActive, s?.cancelledAt];
  };

  it('해지를 적으면 구독이 꺼지고, 재개를 적으면 다시 켜진다', async () => {
    const sub = await monthly();
    await svc.addHistoryEvent(USER, sub.id, { eventType: 'cancelled', effectiveDate: '2026-11-20' });
    expect(await state(sub.id)).toEqual([false, '2026-11-20']);
    expect((await svc.getSummary(USER)).activeCount).toBe(0);

    await svc.addHistoryEvent(USER, sub.id, { eventType: 'resumed', effectiveDate: '2026-12-12' });
    expect(await state(sub.id)).toEqual([true, null]);
    expect((await svc.findById(USER, sub.id))?.nextPaymentDate).toBe('2027-01-10');
    // 꺼져 있던 12월 10일 결제는 세지 않는다 (3월~11월 9번)
    expect((await svc.getCumulative(USER, sub.id))?.expectedCount).toBe(9);
  });

  it('지난 해지를 뒤늦게 적어도 그 뒤에 다시 켠 구독은 켜진 채다', async () => {
    const sub = await monthly();
    await svc.addHistoryEvent(USER, sub.id, { eventType: 'resumed', effectiveDate: '2026-10-01' });
    await svc.addHistoryEvent(USER, sub.id, { eventType: 'cancelled', effectiveDate: '2026-08-01' });
    expect(await state(sub.id)).toEqual([true, null]);
  });

  it('잘못 적은 해지를 지우면 다시 켜지고, 해지 단추로 끈 구독은 기록을 지워도 꺼진 채다', async () => {
    const sub = await monthly();
    const wrong = await svc.addHistoryEvent(USER, sub.id, { eventType: 'cancelled', effectiveDate: '2026-12-15' });
    await svc.deleteHistoryEvent(USER, sub.id, wrong.id);
    expect(await state(sub.id)).toEqual([true, null]);

    // 단추: PUT 뒤에 같은 날 히스토리를 적는다
    await svc.update(USER, sub.id, { isActive: false, cancelledAt: '2026-12-15' });
    const byButton = await svc.addHistoryEvent(USER, sub.id, { eventType: 'cancelled', effectiveDate: '2026-12-15' });
    expect(await state(sub.id)).toEqual([false, '2026-12-15']);
    await svc.deleteHistoryEvent(USER, sub.id, byButton.id);
    expect(await state(sub.id)).toEqual([false, '2026-12-15']);
  });

  it('앞날의 해지는 그날 꺼지고, 그 뒤 결제는 미리 알리지 않는다', async () => {
    const sub = await monthly();
    await addToday(sub.id, { eventType: 'cancelled', effectiveDate: '2027-01-09' });
    expect(await state(sub.id)).toEqual([true, null]);
    vi.setSystemTime(new Date('2027-01-08T03:00:00Z'));
    expect([await svc.applyArrived(), (await svc.findUpcoming(3)).length]).toEqual([0, 0]);
    vi.setSystemTime(new Date('2027-01-09T03:00:00Z'));
    expect(await svc.applyArrived()).toBe(1);
    expect(await state(sub.id)).toEqual([false, '2027-01-09']);
    // 그 뒤 사용자가 다시 켜면 예약 작업이 또 끄지 않는다
    await svc.update(USER, sub.id, { isActive: true, cancelledAt: null });
    expect([await svc.applyArrived(), ...(await state(sub.id))]).toEqual([0, true, null]);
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

  it('앞날의 가격은 그날(서울 자정)부터 지금 금액이 된다', async () => {
    const sub = await svc.create(USER, dto({ currentAmount: 10000, billingCycle: 'monthly' }));
    await addToday(sub.id, { ...price('2027-01-10', 12), currency: 'USD' });
    expect(await current(sub.id)).toBe(10000);
    expect(await svc.getCumulative(USER, sub.id)).toMatchObject({ totalPaid: 100000, currentPricePaid: 100000 });

    // 1월 10일 결제 알림은 바뀔 가격으로
    vi.setSystemTime(new Date('2027-01-09T14:59:00Z'));
    expect(await svc.applyArrived()).toBe(0);
    expect(await svc.findUpcoming(3)).toMatchObject([{ currentAmount: 10000, dueAmount: 12, dueCurrency: 'USD' }]);

    vi.setSystemTime(new Date('2027-01-09T15:05:00Z'));
    expect(await svc.applyArrived()).toBe(1);
    expect(await svc.findById(USER, sub.id)).toMatchObject({ currentAmount: 12, currency: 'USD' });
    expect(await svc.applyArrived()).toBe(0);
  });

  it('앞날의 가격을 지우면 지금 금액은 그대로이고, 미리 적지 않은 기록은 예약 작업이 건드리지 않는다', async () => {
    const sub = await svc.create(USER, dto({ currentAmount: 10000 }));
    const next = await addToday(sub.id, price('2027-01-10', 12000));
    await svc.deleteHistoryEvent(USER, sub.id, next.id);
    expect(await current(sub.id)).toBe(10000);

    await addToday(sub.id, price('2026-12-15', 13000));
    await svc.update(USER, sub.id, { currentAmount: 15000 });
    vi.setSystemTime(new Date('2027-02-01T03:00:00Z'));
    expect(await svc.applyArrived()).toBe(0);
    expect(await current(sub.id)).toBe(15000);
  });
});

describe('수정', () => {
  const form = {
    serviceName: '클라우드', billingCycle: 'yearly', startedAt: '2026-03-10',
    category: '업무', url: 'https://example.com/', billingTimezone: '',
  };
  /** 수정 창이 보내는 그대로: 본문 → 검증 → 저장 */
  const save = (id: string, over: Partial<typeof form>) =>
    svc.update(USER, id, updateSubscriptionSchema.parse(JSON.parse(JSON.stringify(editRequestBody({ ...form, ...over }, 10)))));

  it('카테고리와 주소를 비우면 지워지고, 보내지 않은 칸은 그대로다', async () => {
    const sub = await svc.create(USER, dto({ category: '업무', url: 'https://example.com/', description: '설명' }));
    const kept = await svc.update(USER, sub.id, { serviceName: '새 이름' });
    expect([kept?.category, kept?.url, kept?.description]).toEqual(['업무', 'https://example.com/', '설명']);
    const cleared = await save(sub.id, { category: '', url: '' });
    expect([cleared?.category, cleared?.url, cleared?.description]).toEqual([null, null, '설명']);
  });

  it('시작일을 고치면 저장되고 다음 결제일·누적도 새 시작일로 센다', async () => {
    const sub = await svc.create(USER, dto());
    const edited = await save(sub.id, { startedAt: '2024-06-10' });
    expect([edited?.startedAt, edited?.nextPaymentDate]).toEqual(['2024-06-10', '2027-06-10']);

    const cum = await svc.getCumulative(USER, sub.id);
    expect([cum?.expectedCount, cum?.totalPaid]).toEqual([3, 357000]);
    expect(cum?.periods.map((p) => [p.effectiveDate, p.paymentCount])).toEqual([['2024-06-10', 3]]);
    expect((await svc.getStatusHistory(sub.id)).map((h) => h.changedAt)).toEqual(['2024-06-10']);
  });

  it('수정 창은 금액과 통화를 보내지 않는다 (가격 기록으로만 바뀐다)', async () => {
    expect(Object.keys(editRequestBody(form, 10))).not.toEqual(expect.arrayContaining(['currency']));
    expect(Object.keys(editRequestBody(form, 10))).not.toEqual(expect.arrayContaining(['currentAmount']));
    const sub = await svc.create(USER, dto());
    const saved = await save(sub.id, { serviceName: '새 이름' });
    expect([saved?.serviceName, saved?.currentAmount, saved?.currency]).toEqual(['새 이름', 119000, 'KRW']);
  });

  it('예전에 틀린 달로 저장된 연 결제는 수정 창에서 저장할 때만 시작한 달로 맞춘다', async () => {
    const sub = await svc.create(USER, dto());
    const wrong = () => db.query('UPDATE subscription_services SET next_payment_date = $1 WHERE id = $2', ['2027-12-10', sub.id]);
    await wrong();
    await svc.advanceOverdue();
    await svc.update(USER, sub.id, { description: '설명만' });
    expect((await svc.findById(USER, sub.id))?.nextPaymentDate).toBe('2027-12-10');
    expect((await save(sub.id, {}))?.nextPaymentDate).toBe('2027-03-10');
  });

  it('월 결제와 맞는 달의 연 결제는 그대로 저장해도 다음 결제일이 움직이지 않는다', async () => {
    const yearly = await svc.create(USER, dto());
    const monthly = await svc.create(USER, dto({ billingCycle: 'monthly' }));
    vi.setSystemTime(new Date('2027-04-20T03:00:00Z'));
    expect((await save(yearly.id, {}))?.nextPaymentDate).toBe('2027-03-10');
    expect((await save(monthly.id, { billingCycle: 'monthly' }))?.nextPaymentDate).toBe('2027-01-10');
  });
});

describe('누적 금액', () => {
  it('달러 구독은 센트까지 더하고, 원화는 원 단위로', async () => {
    const usd = await svc.create(USER, dto({ currency: 'USD', currentAmount: 10.99, billingCycle: 'monthly', startedAt: '2026-10-10' }));
    const cum = await svc.getCumulative(USER, usd.id);
    expect(cum).toMatchObject({ totalPaid: 32.97, currentPricePaid: 32.97, averageMonthly: 14.99 });
    expect(cum?.expectedByCurrency).toEqual([{ currency: 'USD', amount: 32.97 }]);

    const krw = await svc.create(USER, dto({ currentAmount: 9900, billingCycle: 'monthly', startedAt: '2026-10-10' }));
    expect(await svc.getCumulative(USER, krw.id)).toMatchObject({ totalPaid: 29700, averageMonthly: 13500 });
  });
});
