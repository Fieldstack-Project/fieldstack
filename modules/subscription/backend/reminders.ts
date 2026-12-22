import type { SubscriptionService } from './service.js';

// ── 구독 결제 예정 알림 (단계 13) ──────────────────────────────────
//
// - Core 알림함(services.notifications)에 "결제 예정"만 남긴다. 예정일이 됐다고 지출을 만들지 않는다
//   (결제 예정과 실제 지출 분리 — 가계부 연동은 단계 14).
// - 결제일 REMIND_DAYS일 전부터 결제일 당일까지 한 번 알린다. 같은 구독·같은 결제일은 한 번만 (dedupeKey).
// - 날짜는 서버 시간 기준 (findDueToday 와 같음).
// - 알림 서비스가 없는 예전 Core 에서도 모듈이 돌도록 덕 타이핑 + 선택.

export const PAYMENT_DUE_EVENT = 'subscription.payment_due';
export const REMIND_DAYS = 3;

export interface NotificationsLike {
  registerEvent(def: {
    id: string;
    audience: 'user' | 'admin';
    source: string;
    label: { ko: string; en: string };
    description: { ko: string; en: string };
    defaultEnabled: boolean;
  }): void;
  unregisterSource(source: string): void;
  notifyUser(
    userId: string,
    input: { event: string; title: string; body?: string; level?: 'info' | 'ok' | 'warn' | 'error'; link?: string | null; dedupeKey?: string | null },
  ): Promise<unknown>;
}

export function registerPaymentDueEvent(n: NotificationsLike): void {
  n.registerEvent({
    id: PAYMENT_DUE_EVENT,
    audience: 'user',
    source: 'subscription',
    label: { ko: '구독 결제 예정', en: 'Upcoming subscription payment' },
    description: {
      ko: `결제일 ${REMIND_DAYS}일 전부터 한 번 알립니다. 가계부에 지출로 기록하지는 않습니다.`,
      en: `Remind once, up to ${REMIND_DAYS} days before the billing date. Nothing is added to the ledger.`,
    },
    defaultEnabled: true,
  });
}

function daysBetween(from: Date, ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
  const b = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
  return Math.round((b - a) / 86_400_000);
}

const SYMBOLS: Record<string, string> = { KRW: '₩', USD: '$', EUR: '€', JPY: '¥', GBP: '£' };

function money(amount: number, currency: string): string {
  const sym = SYMBOLS[currency] ?? `${currency} `;
  return currency === 'KRW' || currency === 'JPY'
    ? `${sym}${Math.round(amount).toLocaleString('en-US')}`
    : `${sym}${amount.toFixed(2)}`;
}

/** 다가오는 결제를 알린다. 새로 만든 알림 수 */
export async function remindUpcomingPayments(service: SubscriptionService, n: NotificationsLike, now = new Date()): Promise<number> {
  const subs = await service.findUpcoming(REMIND_DAYS, now);
  let made = 0;
  for (const sub of subs) {
    const left = daysBetween(now, sub.nextPaymentDate);
    const when = left <= 0 ? '오늘' : left === 1 ? '내일' : `${left}일 뒤`;
    const created = await n.notifyUser(sub.userId, {
      event: PAYMENT_DUE_EVENT,
      level: 'info',
      title: `${sub.serviceName} 결제 예정 — ${when} (${sub.nextPaymentDate})`,
      body: `${money(sub.currentAmount, sub.currency)} · ${sub.billingCycle === 'yearly' ? '연간' : '월간'} 결제 예정입니다. 예정일 뿐이며 가계부에 지출로 기록하지 않았습니다.`,
      link: '#subscription',
      dedupeKey: `subscription:${sub.id}:${sub.nextPaymentDate}`,
    });
    if (created) made += 1;
  }
  return made;
}
