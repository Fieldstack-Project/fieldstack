import type { Router } from 'express';

import type { DbProvider } from '@fieldstack/core' with { "resolution-mode": "import" };

import type { FileStore } from './file-store.js';
import { LedgerService, type RatesLike, type SubscriptionPaymentsLike } from './service.js';
import { createLedgerRouter } from './routes.js';

// ── Module Loader 계약 ────────────────────────────────────────
//
// module-registry.ts가 이 파일을 동적으로 import하고
// `createRouter(services)` 를 호출해 Express Router를 얻는다.
//
// ⚠️ @fieldstack/core에서 값(value)을 import하면 모듈 디렉터리에서
//    경로를 찾지 못해 런타임 오류가 발생한다.
//    마이그레이션 실행은 module-registry.ts에서 처리하고,
//    DB 프로바이더는 services.db를 통해 주입받는다.

interface ModuleServices {
  jwtManager: { verifyAccessToken(token: string): Promise<{ userId: string; email: string }> };
  db: DbProvider;
  // 영구 데이터 위치 (apps/api config/data-paths.ts의 DataPaths)
  dataPaths: { root: string; legacy: { workDir: string } };
  // Core 파일 저장소 (로컬·NAS·S3 — 어느 저장소인지는 관리자 규칙)
  storage: FileStore;
  // Core 알림함 (단계 13 — 없는 예전 Core 에서도 돌게 선택)
  notifications?: {
    notifyUser(
      userId: string,
      input: { event: string; title: string; body?: string; level?: 'info' | 'ok' | 'warn' | 'error'; link?: string | null },
    ): Promise<unknown>;
  };
  // 단계 14 — 없는 예전 Core 에서도 돌게 선택
  eventBus?: {
    on(event: string, handler: (payload: unknown) => unknown): () => void;
    emit(event: string, payload: unknown): void;
    emitAsync?(event: string, payload: unknown): Promise<unknown[]>;
  };
  serviceRegistry?: {
    register(name: string, service: unknown): void;
    unregister(name: string): boolean;
    getService<T>(name: string): T | undefined;
  };
  exchangeRates?: RatesLike;
  prefs?: { get(userId: string): Promise<{ timezone: string | null; currency: string | null }> };
}

/** 구독 모듈이 결제 확인 창에서 쓰는 후보 조회 (ServiceRegistry 'ledger.links') */
export interface LedgerLinksApi {
  candidates: LedgerService['linkCandidates'];
}

interface SubscriptionPaymentEvent {
  sourceKey: string;
  userId: string;
  serviceName: string;
  amount: number;
  currency: string;
  date: string;
  dueDate?: string;
  linkEntryId?: string | null;
  /** 실제 청구된 금액 (해외 결제, 선택) */
  settledAmount?: number | null;
  settledCurrency?: string | null;
}

let unsubscribers: Array<() => void> = [];

export function createRouter(services: ModuleServices): Router {
  // 새 영수증은 Core 저장소에 쓴다 (기본: 로컬 = <데이터 루트>/uploads/ledger/receipts).
  // 예전 위치(실행 폴더) 영수증은 실행 폴더 기준으로 읽기만 한다.
  const bus = services.eventBus;
  const service = new LedgerService(
    services.db,
    { dataRoot: services.dataPaths.root, legacyBaseDir: services.dataPaths.legacy.workDir },
    services.storage,
    {
      rates: services.exchangeRates,
      currencyOf: services.prefs ? async (userId) => (await services.prefs!.get(userId)).currency : undefined,
      subscriptionPayments: () => services.serviceRegistry?.getService<SubscriptionPaymentsLike>('subscription.payments'),
      emit: async (event, payload) => {
        if (!bus) return;
        if (bus.emitAsync) await bus.emitAsync(event, payload);
        else bus.emit(event, payload);
      },
    },
  );

  // ── 구독 결제 확정 → 가계부 한 건 (재전송·재실행에도 한 건, sourceKey) ──
  // 예정일이 됐다고 오는 이벤트는 없다 (구독 모듈은 "결제됨" 확인 때만 보냄).
  for (const u of unsubscribers) u();
  unsubscribers = [];
  if (bus) {
    unsubscribers.push(
      bus.on('subscription:payment', (p) => {
        const e = p as SubscriptionPaymentEvent;
        if (!e || typeof e.sourceKey !== 'string' || !e.userId) return undefined;
        return service.recordExternalPayment(e);
      }),
    );
  }
  const links: LedgerLinksApi = { candidates: (userId, q) => service.linkCandidates(userId, q) };
  services.serviceRegistry?.register('ledger.links', links);

  services.storage.registerKind({
    module: 'ledger',
    kind: 'receipt',
    label: '가계부 영수증',
    folder: 'receipts',
    listRefs: () => service.listReceiptRefs(),
  });
  return createLedgerRouter(service, services.jwtManager, async (userId, r) => {
    await services.notifications?.notifyUser(userId, {
      event: 'import.result',
      level: r.errors > 0 ? 'warn' : 'ok',
      title: `가계부 CSV 가져오기 완료 — ${r.inserted}건 추가`,
      body: `추가 ${r.inserted}건${r.skippedDuplicates > 0 ? `, 중복이라 건너뜀 ${r.skippedDuplicates}건` : ''}${r.errors > 0 ? `, 읽지 못한 줄 ${r.errors}개` : ''}`,
      link: '#ledger',
    });
  });
}

/** 모듈 언로드 시 (이벤트 받기·서비스 등록 해제) */
export function shutdown(services: Pick<ModuleServices, 'serviceRegistry'>): void {
  for (const u of unsubscribers) u();
  unsubscribers = [];
  services.serviceRegistry?.unregister('ledger.links');
}
