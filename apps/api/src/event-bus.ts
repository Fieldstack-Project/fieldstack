import { EventEmitter } from 'node:events';

// ── 이벤트 페이로드 타입 정의 ────────────────────────────────────
//
// 새 이벤트 추가 시 이 인터페이스에만 추가하면 emit/on/once 전체에 자동 반영.

export interface EventPayloads {
  /**
   * 구독 결제 **확정** (단계 14) — 사용자가 "결제됨"을 눌렀을 때만 발행한다. 예정일이 됐다고 발행하지 않는다.
   * 가계부가 받아서 sourceKey 로 한 건만 만들거나(이미 있으면 그대로) linkEntryId 거래에 연결한다.
   * 같은 내용을 다시 보내도(재전송·재실행) 결과는 같다. 응답: { entryId, created, linked }.
   */
  'subscription:payment': {
    /** 같은 결제의 고정 식별자 'subscription:<subscriptionId>:<dueDate>' */
    sourceKey: string;
    subscriptionId: string;
    userId: string;
    serviceName: string;
    /** 실제 결제 금액·통화 (원통화) */
    amount: number;
    currency: string;
    /** 실제 결제일 YYYY-MM-DD */
    date: string;
    /** 예정일 YYYY-MM-DD (청구 시간대 기준 날짜) */
    dueDate: string;
    /** 새로 만들지 않고 이 가계부 거래에 연결 */
    linkEntryId?: string | null;
    priceHistoryId: string | null;
  };
  /** 가계부가 CSV 거래를 구독 결제에 맞췄을 때 — 구독 모듈이 그 결제를 "결제됨"으로 표시 */
  'ledger:subscription-matched': {
    sourceKey: string;
    userId: string;
    entryId: string;
    date: string;
    amount: number;
    currency: string;
  };
  /** 가계부 거래가 지워짐 — 연결된 구독 결제의 연결을 끊는다 */
  'ledger:entry-deleted': {
    entryId: string;
    userId: string;
    sourceKey: string | null;
  };
  /** 구독 가격 변경 */
  'subscription:price-changed': {
    subscriptionId: string;
    userId: string;
    previousAmount: number;
    newAmount: number;
    currency: string;
    effectiveDate: string;  // YYYY-MM-DD
  };
  /** 가계부 항목 생성 완료 */
  'ledger:created': {
    entryId: string;
    userId: string;
  };
}

export type EventName = keyof EventPayloads;

type Handler<K extends EventName> = (payload: EventPayloads[K]) => unknown;

// ── EventBus 싱글턴 ───────────────────────────────────────────────
//
// Node.js EventEmitter 위에 타입-안전 래퍼를 얹은 구조.
// 모든 모듈은 services.eventBus를 통해 접근한다.
//
// on() 반환값(unsubscribe 함수)을 모듈 종료 시 반드시 호출해
// 메모리 누수를 방지할 것.

export class EventBus {
  private static _instance: EventBus | null = null;
  private readonly emitter = new EventEmitter();

  private constructor() {
    // EventEmitter 기본 리스너 한도(10)를 늘려 대규모 모듈 환경 대비
    this.emitter.setMaxListeners(100);
  }

  public static getInstance(): EventBus {
    if (!EventBus._instance) {
      EventBus._instance = new EventBus();
    }
    return EventBus._instance;
  }

  /** 이벤트 발행 */
  public emit<K extends EventName>(event: K, payload: EventPayloads[K]): void {
    this.emitter.emit(event, payload);
  }

  /**
   * 이벤트를 보내고 모든 받는 쪽이 끝날 때까지 기다린다 (단계 14).
   * 받는 쪽의 반환값을 순서대로 돌려준다. 하나가 실패하면 그 오류로 실패한다(나머지는 끝까지 돈다).
   * 받는 쪽이 없으면 빈 배열 — 부르는 쪽이 "아직 기록 안 됨"으로 다룬다.
   */
  public async emitAsync<K extends EventName>(event: K, payload: EventPayloads[K]): Promise<unknown[]> {
    const handlers = this.emitter.listeners(event) as ((p: EventPayloads[K]) => unknown)[];
    const settled = await Promise.allSettled(handlers.map(async (h) => h(payload)));
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
    return settled.map((r) => (r as PromiseFulfilledResult<unknown>).value);
  }

  /**
   * 이벤트 구독.
   * @returns unsubscribe 함수 — 모듈 종료 시 반드시 호출할 것.
   */
  public on<K extends EventName>(event: K, handler: Handler<K>): () => void {
    this.emitter.on(event, handler as (...args: unknown[]) => void);
    return () => this.off(event, handler);
  }

  /**
   * 단발 이벤트 구독 (한 번 수신 후 자동 해제).
   * @returns unsubscribe 함수
   */
  public once<K extends EventName>(event: K, handler: Handler<K>): () => void {
    this.emitter.once(event, handler as (...args: unknown[]) => void);
    return () => this.off(event, handler);
  }

  /** 특정 핸들러 해제 */
  public off<K extends EventName>(event: K, handler: Handler<K>): void {
    this.emitter.off(event, handler as (...args: unknown[]) => void);
  }

  /** 특정 이벤트의 모든 리스너 해제 (모듈 언로드 시 활용) */
  public removeAllListeners(event?: EventName): void {
    this.emitter.removeAllListeners(event);
  }

  /** 현재 등록된 리스너 수 (디버깅용) */
  public listenerCount(event: EventName): number {
    return this.emitter.listenerCount(event);
  }
}
