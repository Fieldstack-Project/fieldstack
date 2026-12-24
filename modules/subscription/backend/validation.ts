import { z } from 'zod';

const CURRENCIES = ['KRW', 'USD', 'EUR', 'JPY', 'GBP'] as const;
const BILLING_CYCLES = ['monthly', 'yearly'] as const;
const EVENT_TYPES = ['price_change', 'cancelled', 'resumed', 'plan_change', 'memo'] as const;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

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
  startedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  billingTimezone,
  category: z.string().max(50).optional(),
  description: z.string().max(500).optional(),
  url: z.string().url().optional().or(z.literal('')),
  tags: z.array(z.string().max(30)).max(10).optional(),
});

export const updateSubscriptionSchema = createSubscriptionSchema
  .partial()
  .extend({
    isActive: z.boolean().optional(),
    cancelledAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  });

export const createNoteSchema = z.object({
  content: z.string().min(1).max(1000),
});

export const createHistoryEventSchema = z.discriminatedUnion('eventType', [
  // 금액 변경을 수반하는 이벤트 (price_change, plan_change)
  z.object({
    eventType: z.enum(['price_change', 'plan_change']),
    effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    amount: z.number().nonnegative(),
    currency: z.enum(CURRENCIES),
    reason: z.string().max(200).optional(),
    note: z.string().max(500).optional(),
  }),
  // 금액 변경 없는 이벤트
  z.object({
    eventType: z.enum(['cancelled', 'resumed', 'memo']),
    effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reason: z.string().max(200).optional(),
    note: z.string().max(500).optional(),
  }),
]);

// ── 결제 확인 (단계 14) ──────────────────────────────────────────

export const confirmPaymentSchema = z
  .object({
    dueDate: z.string().regex(DATE),
    paidDate: z.string().regex(DATE).optional(),
    amount: z.number().positive().optional(),
    currency: z.enum(CURRENCIES).optional(),
    ledger: z.enum(['create', 'link', 'none']).default('create'),
    entryId: z.string().uuid().optional(),
  })
  .refine((v) => v.ledger !== 'link' || !!v.entryId, { message: '연결할 가계부 거래(entryId)를 고르세요.', path: ['entryId'] });

export const dueDateSchema = z.object({ dueDate: z.string().regex(DATE) });

export const rangeQuerySchema = z.object({
  from: z.string().regex(DATE),
  to: z.string().regex(DATE),
});

export const monthQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  currency: z.enum(CURRENCIES).optional(),
});

/** @deprecated createPriceHistorySchema → createHistoryEventSchema 로 대체 */
export const createPriceHistorySchema = createHistoryEventSchema;

export { EVENT_TYPES };
