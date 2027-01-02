import { z } from 'zod';
import type { NextFunction, Request, Response } from 'express';

/** 'YYYY-MM-DD' — 달력에 있는 날짜만 (2026-02-30 은 PostgreSQL 에서 오류, SQLite 에서는 그대로 저장된다) */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, '날짜 형식이 올바르지 않습니다 (YYYY-MM-DD)')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, '없는 날짜입니다.');

// ── 카테고리 ──────────────────────────────────────────────────

export const CreateCategorySchema = z.object({
  name: z.string().min(1).max(50),
  type: z.enum(['income', 'expense', 'both']),
  color: z.string().max(20).optional(),
  icon: z.string().max(10).optional(),
  budgetLimit: z.number().positive().nullable().optional(),
});

export const UpdateCategorySchema = CreateCategorySchema.partial();

// ── 결제 수단 ─────────────────────────────────────────────────

export const CreatePaymentMethodSchema = z.object({
  name: z.string().min(1).max(50),
  type: z.enum(['cash', 'credit_card', 'debit_card', 'transfer', 'other']),
});

export const UpdatePaymentMethodSchema = CreatePaymentMethodSchema.partial();

// ── 가계부 항목 ───────────────────────────────────────────────

export const CURRENCIES = ['KRW', 'USD', 'EUR', 'JPY', 'GBP'] as const;

export const CreateEntrySchema = z.object({
  date: isoDate,
  amount: z.number().positive('금액은 0보다 커야 합니다'),
  currency: z.enum(CURRENCIES).optional(),
  type: z.enum(['income', 'expense']),
  categoryId: z.string().uuid().optional(),
  description: z.string().max(200).default(''),
  paymentMethodId: z.string().uuid().optional(),
  notes: z.string().max(1000).optional(),
  tags: z.array(z.string().max(30)).max(10).optional(),
  /** 실제 청구된 금액 (해외 결제, 선택). null 이면 지움 */
  settledAmount: z.number().positive('실제 청구 금액은 0보다 커야 합니다').nullable().optional(),
  settledCurrency: z.enum(CURRENCIES).optional(),
});

// zod 4는 .partial() 안의 .default()도 적용하므로, 그대로 두면 description을 보내지 않은
// 수정 요청이 설명을 ''로 지운다. 수정 스키마에서는 기본값을 뺀다.
export const UpdateEntrySchema = CreateEntrySchema.extend({
  description: z.string().max(200),
  // null 이면 비운다
  categoryId: z.string().uuid().nullable(),
  paymentMethodId: z.string().uuid().nullable(),
  notes: z.string().max(1000).nullable(),
}).partial();

// ── 쿼리 파라미터 ─────────────────────────────────────────────

export const EntryListQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  type: z.enum(['income', 'expense']).optional(),
  categoryId: z.string().uuid().optional(),
  /** 표시 통화 — 주면 다른 통화 거래에 환산값을 붙인다 */
  currency: z.enum(CURRENCIES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const SummaryQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  /** 합계 통화 (표시 통화, 기본 KRW) */
  currency: z.enum(CURRENCIES).optional(),
});

export const CandidatesQuerySchema = z.object({
  date: isoDate,
  amount: z.coerce.number().positive(),
  currency: z.enum(CURRENCIES),
  days: z.coerce.number().int().min(0).max(31).default(5),
});

export const ExportQuerySchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  type: z.enum(['income', 'expense']).optional(),
  categoryId: z.string().uuid().optional(),
});

// ── CSV 가져오기 ──────────────────────────────────────────────

export const ImportMappingSchema = z.object({
  dateCol: z.string().min(1),
  amountCol: z.string().min(1),
  outAmountCol: z.string().optional(),
  typeCol: z.string().optional(),
  incomeValues: z.array(z.string()).optional(),
  fixedType: z.enum(['income', 'expense']).optional(),
  descriptionCol: z.string().optional(),
  categoryCol: z.string().optional(),
  paymentMethodCol: z.string().optional(),
  notesCol: z.string().optional(),
  tagsCol: z.string().optional(),
  amountSignDeterminesType: z.boolean().optional(),
  currencyCol: z.string().optional(),
  currency: z.enum(CURRENCIES).optional(),
});

export const ImportCommitSchema = z.object({
  mapping: ImportMappingSchema,
  skipDuplicates: z.boolean().default(true),
  /** 줄마다 사용자가 고른 것 (없는 줄은 미리보기 기본값) */
  decisions: z
    .array(
      z.object({
        rowIndex: z.number().int().min(0),
        action: z.enum(['new', 'skip', 'link']),
        target: z.string().max(200).optional(),
      }),
    )
    .max(20000)
    .optional(),
});

// ── 미들웨어 헬퍼 ─────────────────────────────────────────────

export function validateBody<T>(schema: z.ZodSchema<T>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      res.status(400).json({ success: false, error: result.error.flatten() });
      return;
    }
    req.body = result.data;
    next();
  };
}

export function validateQuery<T>(schema: z.ZodSchema<T>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      res.status(400).json({ success: false, error: result.error.flatten() });
      return;
    }
    // 검증된 쿼리 파라미터를 req에 저장 (타입 단언)
    (req as Request & { validatedQuery: T }).validatedQuery = result.data;
    next();
  };
}
