// ── Subscription 모듈 공통 타입 ───────────────────────────────────

export type BillingCycle = 'monthly' | 'yearly';
export type SubscriptionCurrency = 'KRW' | 'USD' | 'EUR' | 'JPY' | 'GBP';

// ── 구독 서비스 ───────────────────────────────────────────────────

export interface Subscription {
  id: string;
  userId: string;
  serviceName: string;
  currentAmount: number;
  currency: SubscriptionCurrency;
  billingCycle: BillingCycle;
  /** 결제일 (1~31) */
  billingDay: number;
  /** 구독 시작일 (YYYY-MM-DD) */
  startedAt: string;
  nextPaymentDate: string;   // YYYY-MM-DD
  /** 청구 시간대 (IANA, 예: America/Los_Angeles). null = 사용자 시간대 */
  billingTimezone: string | null;
  isActive: boolean;
  cancelledAt: string | null;
  category: string | null;
  description: string | null;
  url: string | null;
  tags: string[];
  /** 누적 결제 금액 (KRW 환산) */
  totalPaid: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSubscriptionDto {
  serviceName: string;
  currentAmount: number;
  currency: SubscriptionCurrency;
  billingCycle: BillingCycle;
  billingDay: number;
  startedAt?: string;   // YYYY-MM-DD, 기본값: 오늘
  billingTimezone?: string | null;
  category?: string;
  description?: string;
  url?: string;
  tags?: string[];
}

/** 빠진 칸은 그대로 두고, null(또는 빈 글)이면 비운다 */
export interface UpdateSubscriptionDto
  extends Partial<Omit<CreateSubscriptionDto, 'category' | 'description' | 'url'>> {
  category?: string | null;
  description?: string | null;
  url?: string | null;
  isActive?: boolean;
  cancelledAt?: string | null;
}

// ── 히스토리 이벤트 ──────────────────────────────────────────────

export type HistoryEventType = 'price_change' | 'cancelled' | 'resumed' | 'plan_change' | 'memo';

export interface HistoryEvent {
  id: string;
  subscriptionId: string;
  eventType: HistoryEventType;
  effectiveDate: string;   // YYYY-MM-DD
  amount: number | null;   // price_change 이벤트만 사용
  currency: SubscriptionCurrency | null;
  reason: string | null;
  note: string | null;
  createdAt: string;
}

export interface CreateHistoryEventDto {
  eventType: HistoryEventType;
  effectiveDate: string;
  amount?: number;
  currency?: SubscriptionCurrency;
  reason?: string;
  note?: string;
}

/** @deprecated PriceHistory → HistoryEvent 로 대체 */
export type PriceHistory = HistoryEvent;
/** @deprecated CreatePriceHistoryDto → CreateHistoryEventDto 로 대체 */
export type CreatePriceHistoryDto = CreateHistoryEventDto;

// ── 통계 ──────────────────────────────────────────────────────────

export interface SubscriptionSummary {
  /** 합계 통화 (표시 통화) */
  currency: string;
  /** 모든 활성 구독의 월 금액 합계 — 원통화별로 더한 뒤 최신 환율로 currency 환산 (환산 못 한 통화는 빠짐) */
  totalMonthly: number;
  totalYearly: number;
  /** 원통화별 월 금액과 환산 기준 */
  byCurrency: Array<{
    currency: string;
    monthly: number;
    converted: number | null;
    rate: number | null;
    rateDate: string | null;
    source: string | null;
  }>;
  /** 환산하지 못해 합계에 넣지 않은 통화 */
  unconverted: Array<{ currency: string; monthly: number }>;
  activeCount: number;
  inactiveCount: number;
  nextPaymentDate: string | null;   // 가장 가까운 다음 결제일
  nextPaymentServices: string[];    // 해당일 결제 서비스명 목록
}

export interface CumulativeResult {
  subscriptionId: string;
  currency: SubscriptionCurrency;
  totalPaid: number;
  currentPricePaid: number;
  priceChangeCount: number;
  averageMonthly: number;
  daysSinceStart: number;
  /** 실제 구독이 활성화된 기간(일), 해지 기간 제외 */
  activeDays: number;
  periods: CumulativePeriod[];
  /** 일정상 결제 횟수 (예상) */
  expectedCount: number;
  /** 가격 이력에 통화가 섞여 있으면 true (totalPaid 는 구독 통화 금액만) */
  mixedCurrencies: boolean;
  expectedByCurrency: Array<{ currency: string; amount: number }>;
  /** 결제됨으로 확인된 결제 (같은 결제는 한 번만) */
  confirmedCount: number;
  confirmedByCurrency: Array<{ currency: string; amount: number }>;
}

// ── 결제 (단계 14: 예정과 실제 분리) ──────────────────────────────

/**
 * upcoming: 아직 예정일 전 / due: 예정일이 지났는데 확인 안 함(확인 필요)
 * paid: 결제됨 / skipped: 이번엔 결제 안 됨
 */
export type OccurrenceStatus = 'upcoming' | 'due' | 'paid' | 'skipped';

export interface PaymentOccurrence {
  sourceKey: string;
  subscriptionId: string;
  serviceName: string;
  dueDate: string;
  billingTimezone: string;
  expectedAmount: number;
  expectedCurrency: string;
  status: OccurrenceStatus;
  paymentId: string | null;
  paidDate: string | null;
  paidAmount: number | null;
  paidCurrency: string | null;
  /** 실제 청구된 금액 (해외 결제, 보통 표시 통화). 없으면 null */
  settledAmount: number | null;
  settledCurrency: string | null;
  ledgerMode: 'create' | 'link' | 'none' | null;
  ledgerEntryId: string | null;
  confirmedVia: 'manual' | 'csv' | null;
}

export interface ConfirmPaymentDto {
  dueDate: string;
  paidDate?: string;
  amount?: number;
  currency?: SubscriptionCurrency;
  /** create: 가계부에 새 거래 한 건 / link: entryId 거래에 연결 / none: 가계부에 남기지 않음 */
  ledger: 'create' | 'link' | 'none';
  entryId?: string;
  /** 실제 청구된 금액 (해외 결제, 선택) — 결제 통화와 같은 통화면 무시 */
  settledAmount?: number;
  settledCurrency?: SubscriptionCurrency;
}

export interface CumulativePeriod {
  effectiveDate: string;
  endDate: string | null;
  amount: number;
  currency: SubscriptionCurrency;
  paymentCount: number;
  periodTotal: number;
}

// ── 메모 ──────────────────────────────────────────────────────────

export interface SubscriptionNote {
  id: string;
  subscriptionId: string;
  content: string;
  createdAt: string;
}

export interface CreateNoteDto {
  content: string;
}

// ── 상태 이력 ─────────────────────────────────────────────────────

export type SubscriptionStatus = 'active' | 'cancelled';

export interface StatusHistoryEntry {
  id: string;
  subscriptionId: string;
  status: SubscriptionStatus;
  changedAt: string;   // YYYY-MM-DD
  reason: string | null;
  createdAt: string;
}

// ── API 공통 응답 ─────────────────────────────────────────────────

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}
