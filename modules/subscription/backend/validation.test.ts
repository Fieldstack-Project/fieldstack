import { describe, expect, it } from 'vitest';

import { confirmPaymentSchema, createHistoryEventSchema, createSubscriptionSchema, rangeQuerySchema, updateSubscriptionSchema } from './validation.js';

const sub = { serviceName: 'A', currentAmount: 1000, currency: 'KRW', billingCycle: 'monthly', billingDay: 31 };

describe('구독 날짜', () => {
  it('달력에 있는 날짜만 받는다', () => {
    const accepts = (date: string): boolean[] => [
      createSubscriptionSchema.safeParse({ ...sub, startedAt: date }).success,
      updateSubscriptionSchema.safeParse({ startedAt: date }).success,
      createHistoryEventSchema.safeParse({ eventType: 'memo', effectiveDate: date }).success,
      confirmPaymentSchema.safeParse({ dueDate: '2026-04-30', paidDate: date }).success,
      rangeQuerySchema.safeParse({ from: date, to: '2099-12-31' }).success,
    ];
    expect(accepts('2028-02-29')).toEqual([true, true, true, true, true]);
    expect(accepts('2026-02-30')).toEqual([false, false, false, false, false]);
    expect(accepts('2026-13-45')).toEqual([false, false, false, false, false]);
  });
});
