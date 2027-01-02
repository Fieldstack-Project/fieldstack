import { z } from 'zod';

const CURRENCIES = ['KRW', 'USD', 'EUR', 'JPY', 'GBP'] as const;
const BILLING_CYCLES = ['monthly', 'yearly'] as const;
const EVENT_TYPES = ['price_change', 'cancelled', 'resumed', 'plan_change', 'memo'] as const;
/** 'YYYY-MM-DD' — 달력에 있는 날짜만 (2026-02-30 은 PostgreSQL 에서 오류, SQLite 에서는 그대로 저장된다) */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, '날짜 형식이 올바르지 않습니다 (YYYY-MM-DD)')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, '없는 날짜입니다.');

/** http(s) 주소 또는 빈 글 */
const webUrl = z.string().refine((s) => s === '' || (/^https?:\/\//i.test(s) && URL.canParse(s)), '주소는 https:// 로 시작하게 적어 주세요.');

function isTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 청구 시간대 — IANA 이름 (null = 사용자 시간대) */
const billingTimezone = z
  .string()
  .trim()
  .max(64)
  .refine(isTimezone, { message: '시간대 이름이 올바르지 않습니다 (예: Asia/Seoul, America/Los_Angeles).' })
  .nullable()
  .optional();

export const createSubscriptionSchema = z.object({
  serviceName: z.string().min(1).max(100),
  currentAmount: z.number().nonnegative(),
  currency: z.enum(CURRENCIES),
  billingCycle: z.enum(BILLING_CYCLES),
  billingDay: z.number().int().min(1).max(31),
  startedAt: isoDate.optional(),
  billingTimezone,
  category: z.string().max(50).optional(),
  description: z.string().max(500).optional(),
  url: webUrl.optional(),
  tags: z.array(z.string().max(30)).max(10).optional(),
});

export const updateSubscriptionSchema = createSubscriptionSchema
  .partial()
  .extend({
    // null 이면 비운다
    category: z.string().max(50).nullable().optional(),
    description: z.string().max(500).nullable().optional(),
    url: webUrl.nullable().optional(),
    isActive: z.boolean().optional(),
    cancelledAt: isoDate.nullable().optional(),
  });

export const createNoteSchema = z.object({
  content: z.string().min(1).max(1000),
});

export const createHistoryEventSchema = z.discriminatedUnion('eventType', [
  // 금액 변경을 수반하는 이벤트 (price_change, plan_change)
  z.object({
    eventType: z.enum(['price_change', 'plan_change']),
    effectiveDate: isoDate,
    amount: z.number().nonnegative(),
    currency: z.enum(CURRENCIES),
    reason: z.string().max(200).optional(),
    note: z.string().max(500).optional(),
  }),
  // 금액 변경 없는 이벤트
  z.object({
    eventType: z.enum(['cancelled', 'resumed', 'memo']),
    effectiveDate: isoDate,
    reason: z.string().max(200).optional(),
    note: z.string().max(500).optional(),
  }),
]);

// ── 결제 확인 (단계 14) ──────────────────────────────────────────

export const confirmPaymentSchema = z
  .object({
    dueDate: isoDate,
    paidDate: isoDate.optional(),
    amount: z.number().positive().optional(),
    currency: z.enum(CURRENCIES).optional(),
    ledger: z.enum(['create', 'link', 'none']).default('create'),
    entryId: z.string().uuid().optional(),
    /** 실제 청구된 금액 (해외 결제 — 카드사 환율·수수료 포함, 선택) */
    settledAmount: z.number().positive('실제 청구 금액은 0보다 커야 합니다').optional(),
    settledCurrency: z.enum(CURRENCIES).optional(),
  })
  .refine((v) => v.ledger !== 'link' || !!v.entryId, { message: '연결할 가계부 거래(entryId)를 고르세요.', path: ['entryId'] })
  .refine((v) => v.settledAmount === undefined || !!v.settledCurrency, {
    message: '실제 청구 금액의 통화(settledCurrency)를 함께 보내세요.',
    path: ['settledCurrency'],
  });

export const dueDateSchema = z.object({ dueDate: isoDate });

export const rangeQuerySchema = z.object({
  from: isoDate,
  to: isoDate,
});

export const monthQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  currency: z.enum(CURRENCIES).optional(),
});

/** @deprecated createPriceHistorySchema → createHistoryEventSchema 로 대체 */
export const createPriceHistorySchema = createHistoryEventSchema;

export { EVENT_TYPES };
