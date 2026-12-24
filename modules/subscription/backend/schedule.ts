// ── 결제 일정 계산 (단계 14) ──────────────────────────────────────
//
// 예정일·금액은 구독 정보에서 계산한다 (저장하지 않음). 누적 비용·캘린더·확인 대기 목록·CSV 매칭이
// 모두 이 함수 하나를 써서 서로 어긋나지 않는다.
//
// 날짜는 모두 'YYYY-MM-DD' 문자열(시간대 없는 달력 날짜)로 다룬다. "오늘"은 시간대를 받아서 계산한다.

import type { BillingCycle } from '../types/index.js';

export interface PricePoint {
  effectiveDate: string;
  amount: number;
  currency: string;
}

export interface StatusPoint {
  date: string;
  status: 'active' | 'cancelled';
}

export interface ScheduleInput {
  billingDay: number;
  billingCycle: BillingCycle;
  startedAt: string;
  /** 연간 결제의 달을 정하는 기준 (다음 결제일). 없으면 시작일의 달 */
  nextPaymentDate?: string | null;
  isActive: boolean;
  cancelledAt?: string | null;
  currentAmount: number;
  currency: string;
  prices: PricePoint[];
  statuses: StatusPoint[];
}

export interface Occurrence {
  dueDate: string;
  amount: number;
  currency: string;
}

// ── 날짜 도우미 ──────────────────────────────────────────────────

export function ymd(y: number, m0: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m0 + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function daysInMonth(y: number, m0: number): number {
  return new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
}

function parts(s: string): [number, number, number] {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return [y ?? 1970, (m ?? 1) - 1, d ?? 1];
}

export function addDays(s: string, n: number): string {
  const [y, m, d] = parts(s);
  const t = new Date(Date.UTC(y, m, d) + n * 86_400_000);
  return ymd(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
}

export function diffDays(a: string, b: string): number {
  const [ay, am, ad] = parts(a);
  const [by, bm, bd] = parts(b);
  return Math.round((Date.UTC(by, bm, bd) - Date.UTC(ay, am, ad)) / 86_400_000);
}

export function isValidTimezone(tz: string | null | undefined): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function serverTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** 그 시간대의 오늘 날짜 */
export function todayIn(tz: string | null | undefined, now: Date = new Date()): string {
  const zone = isValidTimezone(tz) ? tz : serverTimezone();
  // en-CA 형식은 YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** 그 시간대의 지금 시(0~23) */
export function hourIn(tz: string | null | undefined, now: Date = new Date()): number {
  const zone = isValidTimezone(tz) ? tz : serverTimezone();
  const h = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(now);
  return Number(h) % 24;
}

// ── 예정일 ──────────────────────────────────────────────────────

/** 그 달의 결제일 (31일 결제는 30일·28일 달에 말일로) */
function dueIn(y: number, m0: number, billingDay: number): string {
  return ymd(y, m0, Math.min(billingDay, daysInMonth(y, m0)));
}

/** [from, to] 사이의 결제 예정일 (구독 시작일 전·해지 기간 제외 전) */
export function dueDatesBetween(input: Pick<ScheduleInput, 'billingDay' | 'billingCycle' | 'startedAt' | 'nextPaymentDate'>, from: string, to: string): string[] {
  const out: string[] = [];
  const start = from > input.startedAt ? from : input.startedAt;
  if (start > to) return out;
  const [sy, sm] = parts(start);
  if (input.billingCycle === 'monthly') {
    let y = sy;
    let m = sm;
    for (;;) {
      const d = dueIn(y, m, input.billingDay);
      if (d > to) break;
      if (d >= start) out.push(d);
      m += 1;
      if (m > 11) { m = 0; y += 1; }
    }
  } else {
    const anchorMonth = parts(input.nextPaymentDate || input.startedAt)[1];
    for (let y = sy; ; y++) {
      const d = dueIn(y, anchorMonth, input.billingDay);
      if (d > to) break;
      if (d >= start) out.push(d);
    }
  }
  return out;
}

/** 활성 구간 [from, to) — 해지일 당일부터는 결제 안 됨. 열린 구간의 끝은 null */
export function activeWindows(input: Pick<ScheduleInput, 'startedAt' | 'statuses' | 'isActive' | 'cancelledAt'>): { from: string; to: string | null }[] {
  const windows: { from: string; to: string | null }[] = [];
  let open: string | null = input.startedAt;
  const events = [...input.statuses].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  for (const e of events) {
    if (e.status === 'cancelled' && open !== null) {
      if (e.date > open) windows.push({ from: open, to: e.date });
      open = null;
    } else if (e.status === 'active' && open === null) {
      open = e.date;
    }
  }
  if (open !== null) {
    // 해지 이력은 없는데 지금 꺼져 있으면 해지일(없으면 시작일)에서 닫는다
    if (!input.isActive) {
      const end = input.cancelledAt ?? open;
      if (end > open) windows.push({ from: open, to: end });
    } else {
      windows.push({ from: open, to: null });
    }
  }
  return windows;
}

function inWindows(d: string, windows: { from: string; to: string | null }[]): boolean {
  return windows.some((w) => d >= w.from && (w.to === null || d < w.to));
}

/** 그날 적용되는 가격 (가격 이력 중 적용일이 그날 이전인 마지막 것, 없으면 지금 가격) */
export function priceOn(d: string, input: Pick<ScheduleInput, 'prices' | 'currentAmount' | 'currency'>): { amount: number; currency: string } {
  let found: PricePoint | null = null;
  for (const p of input.prices) {
    if (p.effectiveDate <= d && (!found || p.effectiveDate >= found.effectiveDate)) found = p;
  }
  return found ? { amount: found.amount, currency: found.currency } : { amount: input.currentAmount, currency: input.currency };
}

/** [from, to] 사이에 실제로 결제가 예정된 날과 금액 */
export function occurrences(input: ScheduleInput, from: string, to: string): Occurrence[] {
  const windows = activeWindows(input);
  return dueDatesBetween(input, from, to)
    .filter((d) => inWindows(d, windows))
    .map((d) => ({ dueDate: d, ...priceOn(d, input) }));
}

/** 'subscription:<id>:<dueDate>' — 같은 결제의 고정 식별자 */
export function sourceKeyOf(subscriptionId: string, dueDate: string): string {
  return `subscription:${subscriptionId}:${dueDate}`;
}

export function parseSourceKey(key: string): { subscriptionId: string; dueDate: string } | null {
  const m = /^subscription:([0-9a-fA-F-]{36}):(\d{4}-\d{2}-\d{2})$/.exec(key);
  return m ? { subscriptionId: m[1]!, dueDate: m[2]! } : null;
}
