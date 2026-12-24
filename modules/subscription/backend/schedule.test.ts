import { describe, expect, it } from 'vitest';

import { activeWindows, dueDatesBetween, occurrences, parseSourceKey, priceOn, sourceKeyOf, todayIn } from './schedule.js';

// ── 결제 일정 계산 (단계 14) — 누적 비용·캘린더·확인 대기·CSV 매칭이 모두 이것을 씀 ──

const base = {
  billingDay: 31,
  billingCycle: 'monthly' as const,
  startedAt: '2026-01-15',
  isActive: true,
  currentAmount: 10000,
  currency: 'KRW',
  prices: [],
  statuses: [],
};

describe('결제 일정', () => {
  it('31일 결제는 짧은 달에 말일로 (예전 누적 계산은 2월·4월 결제를 빠뜨림)', () => {
    expect(dueDatesBetween(base, '2026-01-01', '2026-05-31')).toEqual([
      '2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31',
    ]);
    expect(dueDatesBetween({ ...base, startedAt: '2028-01-01', billingDay: 30 }, '2028-02-01', '2028-02-29')).toEqual(['2028-02-29']);
  });

  it('시작일 전 결제는 없음', () => {
    expect(dueDatesBetween({ ...base, billingDay: 10 }, '2026-01-01', '2026-02-28')).toEqual(['2026-02-10']);
  });

  it('연간 결제는 다음 결제일의 달 기준', () => {
    const yearly = { ...base, billingCycle: 'yearly' as const, billingDay: 3, startedAt: '2024-06-01', nextPaymentDate: '2027-03-03' };
    expect(dueDatesBetween(yearly, '2024-01-01', '2026-12-31')).toEqual(['2025-03-03', '2026-03-03']);
  });

  it('일시 중지(해지)·재개 기간을 빼고, 가격 이력대로 금액', () => {
    const input = {
      ...base,
      billingDay: 5,
      statuses: [
        { date: '2026-03-01', status: 'cancelled' as const },
        { date: '2026-05-01', status: 'active' as const },
      ],
      prices: [
        { effectiveDate: '2026-01-15', amount: 9000, currency: 'KRW' },
        { effectiveDate: '2026-05-10', amount: 12000, currency: 'KRW' },
      ],
    };
    expect(activeWindows(input)).toEqual([
      { from: '2026-01-15', to: '2026-03-01' },
      { from: '2026-05-01', to: null },
    ]);
    expect(occurrences(input, '2026-01-01', '2026-06-30')).toEqual([
      { dueDate: '2026-02-05', amount: 9000, currency: 'KRW' },
      { dueDate: '2026-05-05', amount: 9000, currency: 'KRW' },
      { dueDate: '2026-06-05', amount: 12000, currency: 'KRW' },
    ]);
    expect(priceOn('2026-01-01', input)).toEqual({ amount: 10000, currency: 'KRW' });
  });

  it('꺼져 있고 해지 이력이 없으면 해지일에서 끝남', () => {
    expect(activeWindows({ ...base, isActive: false, cancelledAt: '2026-04-01' })).toEqual([{ from: '2026-01-15', to: '2026-04-01' }]);
  });

  it('"오늘"은 시간대마다 다름', () => {
    const now = new Date(Date.UTC(2026, 11, 24, 16, 30));
    expect(todayIn('Asia/Seoul', now)).toBe('2026-12-25');
    expect(todayIn('America/New_York', now)).toBe('2026-12-24');
    expect(todayIn('UTC', now)).toBe('2026-12-24');
  });

  it('결제 식별자', () => {
    const id = '0b6f1b9e-1111-4222-8333-444455556666';
    expect(parseSourceKey(sourceKeyOf(id, '2026-12-05'))).toEqual({ subscriptionId: id, dueDate: '2026-12-05' });
    expect(parseSourceKey('subscription:x:2026-12-05')).toBeNull();
  });
});
