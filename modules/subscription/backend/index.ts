import type { Router } from 'express';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { PaymentOccurrence } from '../types/index.js';
import { type EventBusLike, type LedgerLinksLike, PaymentService } from './payments.js';
import { type RatesLike, SubscriptionService } from './service.js';
import { createSubscriptionRouter } from './routes.js';
import { type NotificationsLike, registerPaymentDueEvent, remindUpcomingPayments } from './reminders.js';

// ── 모듈 서비스 계약 (duck-type) ──────────────────────────────────
interface JwtManager {
  verifyAccessToken(token: string): Promise<{ userId: string; email: string }>;
}

interface Scheduler {
  register(def: {
    name: string;
    cronExpr: string;
    handler: () => Promise<void> | void;
    timezone?: string;
  }): void;
  unregister(name: string): boolean;
}

interface ServiceRegistryLike {
  register(name: string, service: unknown): void;
  unregister(name: string): boolean;
  getService<T>(name: string): T | undefined;
}

interface ModuleServices {
  db: DbProvider;
  jwtManager: JwtManager;
  eventBus: EventBusLike;
  scheduler: Scheduler;
  // Core 알림함 (단계 13 — 없는 예전 Core 에서도 돌게 선택)
  notifications?: NotificationsLike;
  // 단계 14 — 없는 예전 Core 에서도 돌게 선택
  serviceRegistry?: ServiceRegistryLike;
  exchangeRates?: RatesLike;
  prefs?: { get(userId: string): Promise<{ timezone: string | null; currency: string | null }> };
}

/** 가계부가 CSV 매칭에 쓰는 구독 결제 목록 (ServiceRegistry 'subscription.payments') */
export interface SubscriptionPaymentsApi {
  listOccurrences(userId: string, from: string, to: string): Promise<PaymentOccurrence[]>;
}

// ── 해제 함수 보관 ─────────────────────────────────────────────────
let unsubscribers: Array<() => void> = [];
let startupTimers: ReturnType<typeof setTimeout>[] = [];

export function createRouter(services: ModuleServices): Router {
  const { db, jwtManager, eventBus, scheduler } = services;
  const tzOf = services.prefs ? async (userId: string) => (await services.prefs!.get(userId)).timezone : undefined;
  const service = new SubscriptionService(db, tzOf);
  const payments = new PaymentService(db, service, {
    eventBus,
    rates: services.exchangeRates,
    ledgerLinks: () => services.serviceRegistry?.getService<LedgerLinksLike>('ledger.links'),
  });

  // ── Scheduler: 미리 적어 둔 가격·해지 반영 + 다음 결제일 갱신만 (매시 5분) ─────────────────────
  // 예전: 매일 자정 결제일이 된 구독마다 'subscription:payment'(지출 기록용)를 보냈다.
  // 단계 14: 예정일이 됐다는 이유만으로 지출을 만들지 않는다 → 이벤트는 사용자가 "결제됨"을 눌렀을 때만.
  // 청구 시간대가 구독마다 다를 수 있어 매시간 확인한다 (옮길 것이 없으면 아무 일도 안 함).
  scheduler.register({
    name: 'subscription-payment-check',
    cronExpr: '5 * * * *',
    handler: async () => {
      await service.applyArrived();
      await service.advanceOverdue();
    },
  });

  // ── 결제 예정 알림 (Core 알림함) — 매시간 + 서버가 켜진 뒤 한 번. "오늘"은 사용자 시간대 (같은 결제는 한 번만 알림) ──
  const notifications = services.notifications;
  if (notifications) {
    registerPaymentDueEvent(notifications);
    const remind = async (): Promise<void> => {
      await remindUpcomingPayments(service, notifications);
    };
    scheduler.register({
      name: 'subscription-payment-reminder',
      cronExpr: '0 * * * *',
      handler: remind,
    });
    const t = setTimeout(() => {
      remind().catch(() => undefined);
    }, 5_000);
    t.unref?.();
    startupTimers.push(t);
  }

  // ── 가계부 연동 (Event Bus · ServiceRegistry — 모듈끼리 직접 import 하지 않음) ──
  for (const u of unsubscribers) u();
  unsubscribers = [];
  unsubscribers.push(
    eventBus.on('ledger:subscription-matched', (p) =>
      payments.onLedgerMatched(p as Parameters<PaymentService['onLedgerMatched']>[0]),
    ),
    eventBus.on('ledger:entry-deleted', (p) => payments.onLedgerEntryDeleted(p as { entryId: string; userId: string })),
  );
  const api: SubscriptionPaymentsApi = { listOccurrences: (userId, from, to) => payments.listOccurrences(userId, from, to) };
  services.serviceRegistry?.register('subscription.payments', api);

  // 시작할 때: 미리 적어 둔 가격·해지 반영 + 지난 결제일 옮기기 + 가계부가 받지 못한 확정 결제 다시 보내기 (가계부가 먼저 떠 있도록 조금 뒤에)
  const t2 = setTimeout(() => {
    void service
      .applyArrived()
      .then(() => service.advanceOverdue())
      .catch(() => undefined);
    void payments.resendUnrecorded().catch(() => undefined);
  }, 3_000);
  t2.unref?.();
  startupTimers.push(t2);

  return createSubscriptionRouter(
    service,
    jwtManager,
    async (userId, r) => {
      await notifications?.notifyUser(userId, {
        event: 'import.result',
        level: r.errors > 0 || r.skipped > 0 ? 'warn' : 'ok',
        title: `구독 가져오기 완료 — ${r.imported}건 추가`,
        body: `${r.file}: 추가 ${r.imported}건${r.skipped > 0 ? `, 건너뜀 ${r.skipped}건` : ''}${r.errors > 0 ? `, 읽지 못한 줄 ${r.errors}개` : ''}`,
        link: '#subscription',
      });
    },
    { payments, rates: services.exchangeRates },
  );
}

/** 모듈 언로드 시 호출 (graceful shutdown) */
export function shutdown(services: Pick<ModuleServices, 'scheduler' | 'notifications' | 'serviceRegistry'>): void {
  services.scheduler.unregister('subscription-payment-check');
  services.scheduler.unregister('subscription-payment-reminder');
  services.notifications?.unregisterSource('subscription');
  services.serviceRegistry?.unregister('subscription.payments');
  for (const t of startupTimers) clearTimeout(t);
  startupTimers = [];
  for (const u of unsubscribers) u();
  unsubscribers = [];
}
