import fs from 'node:fs';
import path from 'node:path';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import {
  decodeBuffer,
  detectFormat,
  parseCsv,
  parseImportRows,
  type ParsedImportRow,
} from './csv-import.js';
import { ReceiptFiles, type ReceiptStorageOptions } from './receipt-files.js';
import type { FileStore } from './file-store.js';
import type {
  CategoryStat,
  CreateCategoryDto,
  CreateEntryDto,
  CreatePaymentMethodDto,
  EntryConversion,
  ImportCandidate,
  ImportCommitResult,
  ImportDecision,
  ImportMapping,
  ImportPreviewResult,
  ImportPreviewRow,
  LedgerCategory,
  LedgerEntry,
  LedgerPaymentMethod,
  LedgerSummary,
  UpdateEntryDto,
} from '../types/index.js';

// ── DB Row 타입 정의 ──────────────────────────────────────────

type CategoryRow = {
  id: string;
  user_id: string;
  name: string;
  type: string;
  color: string | null;
  icon: string | null;
  is_default: boolean;
  budget_limit: string | number | null;
  created_at: string;
};

type PaymentMethodRow = {
  id: string;
  user_id: string;
  name: string;
  type: string;
  is_default: boolean;
  created_at: string;
};

type EntryRow = {
  id: string;
  user_id: string;
  // pg 드라이버는 DATE 컬럼을 JS Date 객체로 파싱함, SQLite는 문자열로 반환
  date: string | Date;
  // DECIMAL 컬럼은 드라이버에 따라 문자열 또는 숫자로 반환될 수 있음
  amount: string | number;
  currency: string | null;
  type: string;
  category_id: string | null;
  category_name: string | null;
  description: string;
  payment_method_id: string | null;
  payment_method_name: string | null;
  notes: string | null;
  tags: string | null;
  receipt_path: string | null;
  source_key: string | null;
  import_key: string | null;
  settled_amount?: string | number | null;
  settled_currency?: string | null;
  created_at: string;
  updated_at: string;
};

type CountRow = {
  count: string | number;
};

// ── Row 변환 헬퍼 ─────────────────────────────────────────────

/**
 * pg 드라이버가 DATE 컬럼을 JS Date 객체로 자동 변환하는 경우를 정규화한다.
 * UTC 기준 toISOString()을 쓰면 한국 자정(KST)이 전날 UTC로 밀릴 수 있으므로
 * 로컬 연·월·일을 직접 조합해 YYYY-MM-DD 문자열로 반환한다.
 */
function normalizeDate(val: string | Date): string {
  if (val instanceof Date) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  // SQLite는 'YYYY-MM-DD' 문자열로 반환하지만 뒤에 시각이 붙을 수 있으므로 앞 10자만 사용
  return String(val).slice(0, 10);
}

function rowToEntry(row: EntryRow): LedgerEntry {
  return {
    id: row.id,
    userId: row.user_id,
    date: normalizeDate(row.date),
    amount: Number(row.amount),
    currency: (row.currency ?? 'KRW').toUpperCase(),
    type: row.type as 'income' | 'expense',
    // 지운 카테고리·결제 수단을 가리키던 것은 "없음"으로 (외래 키가 없어 id 만 남는다)
    categoryId: row.category_name === null ? null : row.category_id,
    categoryName: row.category_name,
    description: row.description,
    paymentMethodId: row.payment_method_name === null ? null : row.payment_method_id,
    paymentMethodName: row.payment_method_name,
    notes: row.notes,
    tags: row.tags ? row.tags.split(',').filter(Boolean) : [],
    receiptPath: row.receipt_path ?? null,
    sourceKey: row.source_key ?? null,
    importKey: row.import_key ?? null,
    settledAmount: row.settled_amount != null && row.settled_currency ? Number(row.settled_amount) : null,
    settledCurrency: row.settled_amount != null && row.settled_currency ? row.settled_currency.toUpperCase() : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToCategory(row: CategoryRow): LedgerCategory {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    type: row.type as LedgerCategory['type'],
    color: row.color,
    icon: row.icon,
    isDefault: Boolean(row.is_default),
    budgetLimit: row.budget_limit != null ? Number(row.budget_limit) : null,
    createdAt: row.created_at,
  };
}

function rowToPaymentMethod(row: PaymentMethodRow): LedgerPaymentMethod {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    type: row.type as LedgerPaymentMethod['type'],
    isDefault: Boolean(row.is_default),
    createdAt: row.created_at,
  };
}

function extensionOf(file: string): string {
  const ext = path.extname(file.replace(/\\/g, '/')).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '.bin';
}

// ── 다른 모듈·Core 와의 연결 (덕 타이핑 — 모듈끼리 직접 import 하지 않음) ──

/** Core services.exchangeRates */
export interface RatesLike {
  convert(
    amount: number,
    from: string,
    to: string,
    date?: string | null,
  ): Promise<{ amount: number; currency: string; quote: { rate: number; rateDate: string; source: string } }>;
}

/** 구독 모듈이 ServiceRegistry 'subscription.payments' 로 올리는 결제 목록의 한 줄 */
export interface OccurrenceLike {
  sourceKey: string;
  subscriptionId: string;
  serviceName: string;
  dueDate: string;
  expectedAmount: number;
  expectedCurrency: string;
  status: string;
  paidDate: string | null;
  paidAmount: number | null;
  paidCurrency: string | null;
  ledgerEntryId: string | null;
}

export interface SubscriptionPaymentsLike {
  listOccurrences(userId: string, from: string, to: string): Promise<OccurrenceLike[]>;
}

export interface LedgerDeps {
  rates?: RatesLike;
  /** 사용자 표시 통화 (새 거래·가져오기·합계의 기본 통화) */
  currencyOf?: (userId: string) => Promise<string | null>;
  subscriptionPayments?: () => SubscriptionPaymentsLike | undefined;
  /** 이벤트 보내기 (받는 쪽이 끝날 때까지 기다림) */
  emit?: (event: string, payload: unknown) => Promise<unknown>;
}

/** 가져오기 선택이 맞지 않음 (400) */
export class ImportDecisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportDecisionError';
  }
}

/** 거래에 넣을 수 없는 값 (400) */
export class EntryInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EntryInputError';
  }
}

// ── 서비스 ────────────────────────────────────────────────────

export class LedgerService {
  /** 예전 위치(실행 폴더 data/ledger/receipts) 영수증 — 읽기만 */
  private readonly receipts: ReceiptFiles;

  constructor(
    private readonly db: DbProvider,
    storage: ReceiptStorageOptions,
    /** Core 파일 저장소 (services.storage) — 새 영수증은 여기에 쓰고 ref만 receipt_path에 넣는다 */
    private readonly files: FileStore,
    private readonly deps: LedgerDeps = {},
  ) {
    this.receipts = new ReceiptFiles(storage);
  }

  /** 이 모듈이 쓰는 영수증 ref 목록 (저장소 옮기기 작업이 표에 아직 없는 예전 ref를 찾을 때) */
  async listReceiptRefs(): Promise<string[]> {
    const rows = await this.db.query<{ receipt_path: string }>(
      `SELECT DISTINCT receipt_path FROM ledger_entries WHERE receipt_path IS NOT NULL`,
    );
    return rows.map((r) => r.receipt_path);
  }

  // ── 카테고리 ────────────────────────────────────────────────

  async listCategories(userId: string): Promise<LedgerCategory[]> {
    const rows = await this.db.query<CategoryRow>(
      `SELECT * FROM ledger_categories
       WHERE user_id = $1
       ORDER BY is_default DESC, name ASC`,
      [userId],
    );
    return rows.map(rowToCategory);
  }

  async createCategory(userId: string, dto: CreateCategoryDto): Promise<LedgerCategory> {
    const rows = await this.db.query<CategoryRow>(
      `INSERT INTO ledger_categories (user_id, name, type, color, icon, budget_limit)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [userId, dto.name, dto.type, dto.color ?? null, dto.icon ?? null, dto.budgetLimit ?? null],
    );
    return rowToCategory(rows[0]);
  }

  async updateCategory(
    userId: string,
    categoryId: string,
    dto: Partial<CreateCategoryDto>,
  ): Promise<LedgerCategory | null> {
    const existing = await this.db.query<CategoryRow>(
      `SELECT * FROM ledger_categories WHERE id = $1 AND user_id = $2`,
      [categoryId, userId],
    );
    if (!existing[0]) return null;

    const row = await this.db.query<CategoryRow>(
      `UPDATE ledger_categories
       SET name         = $1,
           type         = $2,
           color        = $3,
           icon         = $4,
           budget_limit = $5
       WHERE id = $6 AND user_id = $7
       RETURNING *`,
      [
        dto.name  ?? existing[0].name,
        dto.type  ?? existing[0].type,
        dto.color !== undefined ? dto.color ?? null : existing[0].color,
        dto.icon  !== undefined ? dto.icon  ?? null : existing[0].icon,
        dto.budgetLimit !== undefined ? dto.budgetLimit ?? null : existing[0].budget_limit,
        categoryId,
        userId,
      ],
    );
    return rowToCategory(row[0]);
  }

  async deleteCategory(userId: string, categoryId: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      `DELETE FROM ledger_categories WHERE id = $1 AND user_id = $2 RETURNING id`,
      [categoryId, userId],
    );
    return rows.length > 0;
  }

  // ── 결제 수단 ────────────────────────────────────────────────

  async listPaymentMethods(userId: string): Promise<LedgerPaymentMethod[]> {
    const rows = await this.db.query<PaymentMethodRow>(
      `SELECT * FROM ledger_payment_methods
       WHERE user_id = $1
       ORDER BY is_default DESC, name ASC`,
      [userId],
    );
    return rows.map(rowToPaymentMethod);
  }

  async createPaymentMethod(
    userId: string,
    dto: CreatePaymentMethodDto,
  ): Promise<LedgerPaymentMethod> {
    const rows = await this.db.query<PaymentMethodRow>(
      `INSERT INTO ledger_payment_methods (user_id, name, type)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [userId, dto.name, dto.type],
    );
    return rowToPaymentMethod(rows[0]);
  }

  async updatePaymentMethod(
    userId: string,
    methodId: string,
    dto: Partial<CreatePaymentMethodDto>,
  ): Promise<LedgerPaymentMethod | null> {
    const existing = await this.db.query<PaymentMethodRow>(
      `SELECT * FROM ledger_payment_methods WHERE id = $1 AND user_id = $2`,
      [methodId, userId],
    );
    if (!existing[0]) return null;

    const row = await this.db.query<PaymentMethodRow>(
      `UPDATE ledger_payment_methods
       SET name = $1,
           type = $2
       WHERE id = $3 AND user_id = $4
       RETURNING *`,
      [
        dto.name ?? existing[0].name,
        dto.type ?? existing[0].type,
        methodId,
        userId,
      ],
    );
    return rowToPaymentMethod(row[0]);
  }

  async deletePaymentMethod(userId: string, methodId: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      `DELETE FROM ledger_payment_methods WHERE id = $1 AND user_id = $2 RETURNING id`,
      [methodId, userId],
    );
    return rows.length > 0;
  }

  // ── 가계부 항목 ──────────────────────────────────────────────

  async listEntries(
    userId: string,
    opts: {
      year?: number;
      month?: number;
      type?: 'income' | 'expense';
      categoryId?: string;
      /** 표시 통화 — 주면 다른 통화 거래에 converted(거래일 환율 환산)를 붙인다 */
      currency?: string;
      page: number;
      limit: number;
    },
  ): Promise<{ items: LedgerEntry[]; total: number }> {
    const conditions: string[] = ['e.user_id = $1'];
    const params: unknown[] = [userId];
    let idx = 2;

    if (opts.year !== undefined && opts.month !== undefined) {
      // 날짜 범위 비교 방식 — PostgreSQL, SQLite 공통 호환
      const from = `${opts.year}-${String(opts.month).padStart(2, '0')}-01`;
      const toYear = opts.month === 12 ? opts.year + 1 : opts.year;
      const toMonth = opts.month === 12 ? 1 : opts.month + 1;
      const to = `${toYear}-${String(toMonth).padStart(2, '0')}-01`;
      conditions.push(`e.date >= $${idx} AND e.date < $${idx + 1}`);
      params.push(from, to);
      idx += 2;
    } else if (opts.year !== undefined) {
      const from = `${opts.year}-01-01`;
      const to = `${opts.year + 1}-01-01`;
      conditions.push(`e.date >= $${idx} AND e.date < $${idx + 1}`);
      params.push(from, to);
      idx += 2;
    }

    if (opts.type) {
      conditions.push(`e.type = $${idx}`);
      params.push(opts.type);
      idx++;
    }

    if (opts.categoryId) {
      conditions.push(`e.category_id = $${idx}`);
      params.push(opts.categoryId);
      idx++;
    }

    const where = conditions.join(' AND ');

    // 전체 건수
    const [countRow] = await this.db.query<CountRow>(
      `SELECT COUNT(*) AS count FROM ledger_entries e WHERE ${where}`,
      params,
    );
    const total = Number(countRow.count);

    // 페이지 데이터 (카테고리, 결제 수단 JOIN)
    const offset = (opts.page - 1) * opts.limit;
    const rows = await this.db.query<EntryRow>(
      `SELECT
         e.*,
         c.name  AS category_name,
         pm.name AS payment_method_name
       FROM ledger_entries e
       LEFT JOIN ledger_categories      c  ON c.id  = e.category_id
       LEFT JOIN ledger_payment_methods pm ON pm.id = e.payment_method_id
       WHERE ${where}
       ORDER BY e.date DESC, e.created_at DESC, e.id
       LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, opts.limit, offset],
    );

    const items = rows.map(rowToEntry);
    if (opts.currency) {
      const target = opts.currency.toUpperCase();
      for (const e of items) {
        if (e.currency === target) continue;
        e.converted = await this.valueIn(e, target);
      }
    }
    return { items, total };
  }

  /**
   * 거래 하나를 target 통화 값으로 (원통화가 target 이 아닐 때).
   * 1) 실제 청구 금액이 target 통화로 적혀 있으면 그 금액 그대로 (kind 'settled')
   * 2) 실제 청구 금액이 다른 통화면 그 금액을 거래일 기준 환율로 환산 (kind 'settled-rate' — 수수료가 들어간 금액이 실제 비용에 더 가까움)
   * 3) 없으면 원금액을 거래일 기준 환율로 환산 (kind 'rate')
   * 못 하면 null — 화면이 "환산 못 함"으로, 합계는 따로.
   */
  private async valueIn(
    e: { amount: number; currency: string; date: string; settledAmount: number | null; settledCurrency: string | null },
    target: string,
  ): Promise<EntryConversion | null> {
    if (e.settledAmount != null && e.settledCurrency === target) {
      return {
        amount: e.settledAmount,
        currency: target,
        kind: 'settled',
        rate: e.amount > 0 ? e.settledAmount / e.amount : 0,
        rateDate: e.date,
        source: 'settled',
      };
    }
    if (!this.deps.rates) return null;
    const [amount, from, kind] =
      e.settledAmount != null && e.settledCurrency
        ? ([e.settledAmount, e.settledCurrency, 'settled-rate'] as const)
        : ([e.amount, e.currency, 'rate'] as const);
    try {
      const c = await this.deps.rates.convert(amount, from, target, e.date);
      return { amount: c.amount, currency: c.currency, kind, rate: c.quote.rate, rateDate: c.quote.rateDate, source: c.quote.source };
    } catch {
      return null;
    }
  }

  /** 실제 청구 금액 정리: 원통화와 같은 통화면 비움, 통화가 없으면 표시 통화 */
  private async settledFor(
    userId: string,
    currency: string,
    amount: number | null | undefined,
    settledCurrency: string | null | undefined,
  ): Promise<{ amount: number | null; currency: string | null }> {
    if (amount == null) return { amount: null, currency: null };
    const cur = (settledCurrency ?? (await this.defaultCurrency(userId))).toUpperCase();
    if (cur === currency.toUpperCase()) return { amount: null, currency: null };
    return { amount: roundMoney(amount, cur), currency: cur };
  }

  async getEntry(userId: string, entryId: string): Promise<LedgerEntry | null> {
    const rows = await this.db.query<EntryRow>(
      `SELECT
         e.*,
         c.name  AS category_name,
         pm.name AS payment_method_name
       FROM ledger_entries e
       LEFT JOIN ledger_categories      c  ON c.id  = e.category_id
       LEFT JOIN ledger_payment_methods pm ON pm.id = e.payment_method_id
       WHERE e.id = $1 AND e.user_id = $2`,
      [entryId, userId],
    );
    return rows[0] ? rowToEntry(rows[0]) : null;
  }

  /** 카테고리·결제 수단은 내 것만 넣을 수 있다 (외래 키가 사용자까지는 막지 않는다) */
  private async checkOwned(userId: string, categoryId: string | null | undefined, paymentMethodId: string | null | undefined): Promise<void> {
    const has = async (table: 'ledger_categories' | 'ledger_payment_methods', id: string) =>
      (await this.db.query<{ id: string }>(`SELECT id FROM ${table} WHERE id = $1 AND user_id = $2`, [id, userId])).length > 0;
    if (categoryId && !(await has('ledger_categories', categoryId))) {
      throw new EntryInputError('카테고리를 찾을 수 없습니다. 목록에서 다시 골라 주세요.');
    }
    if (paymentMethodId && !(await has('ledger_payment_methods', paymentMethodId))) {
      throw new EntryInputError('결제 수단을 찾을 수 없습니다. 목록에서 다시 골라 주세요.');
    }
  }

  async createEntry(userId: string, dto: CreateEntryDto): Promise<LedgerEntry> {
    await this.checkOwned(userId, dto.categoryId, dto.paymentMethodId);
    const tagsStr = dto.tags && dto.tags.length > 0 ? dto.tags.join(',') : null;

    const currency = (dto.currency ?? (await this.defaultCurrency(userId))).toUpperCase();
    const settled = await this.settledFor(userId, currency, dto.settledAmount, dto.settledCurrency);
    const rows = await this.db.query<{ id: string }>(
      `INSERT INTO ledger_entries
         (user_id, date, amount, currency, type, category_id, description, payment_method_id, notes, tags,
          settled_amount, settled_currency)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING id`,
      [
        userId,
        dto.date,
        dto.amount,
        currency,
        dto.type,
        dto.categoryId ?? null,
        dto.description,
        dto.paymentMethodId ?? null,
        dto.notes ?? null,
        tagsStr,
        settled.amount,
        settled.currency,
      ],
    );

    // 생성 후 JOIN 포함 재조회
    return (await this.getEntry(userId, rows[0].id))!;
  }

  async updateEntry(
    userId: string,
    entryId: string,
    dto: UpdateEntryDto,
  ): Promise<LedgerEntry | null> {
    const existing = await this.getEntry(userId, entryId);
    if (!existing) return null;
    await this.checkOwned(userId, dto.categoryId, dto.paymentMethodId);

    const tagsStr =
      dto.tags !== undefined
        ? dto.tags.length > 0
          ? dto.tags.join(',')
          : null
        : existing.tags.length > 0
          ? existing.tags.join(',')
          : null;

    // updated_at을 파라미터로 전달 (PostgreSQL NOW() / SQLite CURRENT_TIMESTAMP 대신)
    const now = new Date().toISOString();
    const currency = (dto.currency ?? existing.currency).toUpperCase();
    // 실제 청구 금액: 보내지 않으면 그대로(통화가 바뀌어 원통화와 같아지면 비움), null 이면 지움
    const settled =
      dto.settledAmount !== undefined
        ? await this.settledFor(userId, currency, dto.settledAmount, dto.settledCurrency ?? existing.settledCurrency)
        : await this.settledFor(userId, currency, existing.settledAmount, dto.settledCurrency ?? existing.settledCurrency);

    await this.db.query(
      `UPDATE ledger_entries SET
         date              = $1,
         amount            = $2,
         type              = $3,
         category_id       = $4,
         description       = $5,
         payment_method_id = $6,
         notes             = $7,
         tags              = $8,
         updated_at        = $9,
         currency          = $12,
         settled_amount    = $13,
         settled_currency  = $14
       WHERE id = $10 AND user_id = $11`,
      [
        dto.date ?? existing.date,
        dto.amount ?? existing.amount,
        dto.type ?? existing.type,
        dto.categoryId !== undefined ? dto.categoryId ?? null : existing.categoryId,
        dto.description ?? existing.description,
        dto.paymentMethodId !== undefined ? dto.paymentMethodId ?? null : existing.paymentMethodId,
        dto.notes !== undefined ? dto.notes ?? null : existing.notes,
        tagsStr,
        now,
        entryId,
        userId,
        currency,
        settled.amount,
        settled.currency,
      ],
    );

    return this.getEntry(userId, entryId);
  }

  async deleteEntry(userId: string, entryId: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string; source_key: string | null }>(
      `DELETE FROM ledger_entries WHERE id = $1 AND user_id = $2 RETURNING id, source_key`,
      [entryId, userId],
    );
    if (rows.length === 0) return false;
    // 구독 결제와 연결된 거래였으면 구독 쪽 연결만 끊는다 (결제됨 표시는 그대로, 다시 만들지 않음)
    if (rows[0]!.source_key) {
      await this.deps.emit?.('ledger:entry-deleted', { entryId, userId, sourceKey: rows[0]!.source_key }).catch(() => undefined);
    }
    return true;
  }

  async exportEntriesCsv(
    userId: string,
    opts: {
      year?: number;
      month?: number;
      type?: 'income' | 'expense';
      categoryId?: string;
    },
  ): Promise<string> {
    const conditions: string[] = ['e.user_id = $1'];
    const params: unknown[] = [userId];
    let idx = 2;

    if (opts.year !== undefined && opts.month !== undefined) {
      const from = `${opts.year}-${String(opts.month).padStart(2, '0')}-01`;
      const toYear = opts.month === 12 ? opts.year + 1 : opts.year;
      const toMonth = opts.month === 12 ? 1 : opts.month + 1;
      const to = `${toYear}-${String(toMonth).padStart(2, '0')}-01`;
      conditions.push(`e.date >= $${idx} AND e.date < $${idx + 1}`);
      params.push(from, to);
      idx += 2;
    } else if (opts.year !== undefined) {
      const from = `${opts.year}-01-01`;
      const to = `${opts.year + 1}-01-01`;
      conditions.push(`e.date >= $${idx} AND e.date < $${idx + 1}`);
      params.push(from, to);
      idx += 2;
    }

    if (opts.type) {
      conditions.push(`e.type = $${idx}`);
      params.push(opts.type);
      idx++;
    }

    if (opts.categoryId) {
      conditions.push(`e.category_id = $${idx}`);
      params.push(opts.categoryId);
    }

    const where = conditions.join(' AND ');
    const rows = await this.db.query<EntryRow>(
      `SELECT
         e.*,
         c.name  AS category_name,
         pm.name AS payment_method_name
       FROM ledger_entries e
       LEFT JOIN ledger_categories      c  ON c.id  = e.category_id
       LEFT JOIN ledger_payment_methods pm ON pm.id = e.payment_method_id
       WHERE ${where}
       ORDER BY e.date DESC, e.created_at DESC, e.id`,
      params,
    );

    const entries = rows.map(rowToEntry);

    // CSV 헤더
    const header = ['날짜', '유형', '금액', '통화', '카테고리', '내용', '결제수단', '메모', '태그'].join(',');

    const escapeCell = (val: string | null | undefined): string => {
      if (val == null) return '';
      // 쉼표·큰따옴표·줄바꿈이 있으면 큰따옴표로 감싸기
      if (/[",\n\r]/.test(val)) return `"${val.replace(/"/g, '""')}"`;
      return val;
    };

    const lines = entries.map((e) =>
      [
        escapeCell(e.date),
        escapeCell(e.type === 'income' ? '수입' : '지출'),
        String(e.amount),
        escapeCell(e.currency),
        escapeCell(e.categoryName),
        escapeCell(e.description),
        escapeCell(e.paymentMethodName),
        escapeCell(e.notes),
        escapeCell(e.tags.join('|')),
      ].join(','),
    );

    return [header, ...lines].join('\r\n');
  }

  // ── CSV 가져오기 ──────────────────────────────────────────────
  //
  // 단계 14: 줄마다 지문(import_key)을 남긴다.
  //  - 이미 가져온 줄(같은 지문)은 "이미 가져옴"으로 건너뛴다 → 같은 CSV 를 다시 넣어도 늘지 않음.
  //  - 지문은 다르지만 같은 거래일 수 있는 것(손으로 넣은 거래, 구독 결제)은 **자동으로 합치지 않고 후보로 보여 준다.**
  //    아주 확실한 경우만 기본값을 "연결"로 둔다: 손으로 넣은 거래는 날짜·금액·내용이 모두 같을 때(예전 중복 규칙),
  //    구독 결제는 서비스 이름이 내용에 들어 있고 금액이 맞을 때. 나머지는 "새 거래"가 기본, 사용자가 고친다.
  //  - 한 후보에는 한 줄만 연결된다 (같은 날 같은 금액 두 줄이면 하나는 연결, 하나는 새 거래).

  private async parseImport(userId: string, fileBuffer: Buffer, overrideMapping?: ImportMapping, currencyHint?: string) {
    const text = decodeBuffer(fileBuffer);
    const allRows = parseCsv(text);
    if (allRows.length < 2) return null;
    const headers = allRows[0]!;
    const dataRows = allRows.slice(1);
    const mapping = overrideMapping ?? detectFormat(headers);
    // 통화: 매핑에 정한 것 → 화면에서 고른 것(처음 미리보기) → 사용자 표시 통화 → KRW
    const currency = (mapping.currency ?? currencyHint ?? (await this.defaultCurrency(userId))).toUpperCase();
    return { headers, dataRows, mapping: { ...mapping, currency }, rows: parseImportRows(dataRows, headers, mapping, currency) };
  }

  private async defaultCurrency(userId: string): Promise<string> {
    const c = this.deps.currencyOf ? await this.deps.currencyOf(userId).catch(() => null) : null;
    return c ?? 'KRW';
  }

  /** 줄마다 후보를 찾고 기본값을 정한다 */
  private async matchRows(userId: string, rows: ParsedImportRow[]): Promise<ImportPreviewRow[]> {
    const valid = rows.filter((r) => !r.parseError && r.mapped.date && r.mapped.amount !== undefined && r.mapped.type);
    const out: ImportPreviewRow[] = rows.map((r) => ({
      ...r,
      status: 'new',
      candidates: [],
      defaultAction: r.parseError ? 'skip' : 'new',
      defaultTarget: null,
      duplicate: false,
    }));
    if (valid.length === 0) return out;

    // 1) 이미 가져온 줄
    const keys = valid.map((r) => r.importKey);
    const importedKeys = new Set<string>();
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      const ph = chunk.map((_, j) => `$${j + 2}`).join(',');
      const got = await this.db.query<{ import_key: string }>(
        `SELECT import_key FROM ledger_entries WHERE user_id = $1 AND import_key IN (${ph})`,
        [userId, ...chunk],
      );
      for (const g of got) importedKeys.add(g.import_key);
    }

    const dates = valid.map((r) => r.mapped.date!).sort();
    const from = addDaysStr(dates[0]!, -3);
    const to = addDaysStr(dates[dates.length - 1]!, 3);

    // 2) 손으로 넣은 거래·구독 결제 거래 (아직 어느 CSV 줄과도 연결되지 않은 것)
    const entries = await this.db.query<{ id: string; date: string | Date; amount: string | number; currency: string; type: string; description: string; source_key: string | null }>(
      `SELECT id, date, amount, currency, type, description, source_key FROM ledger_entries
       WHERE user_id = $1 AND import_key IS NULL AND date >= $2 AND date <= $3`,
      [userId, from, to],
    );
    const entryList = entries.map((e) => ({ ...e, date: normalizeDate(e.date), amount: Number(e.amount) }));

    // 3) 구독 결제 (ServiceRegistry — 구독 모듈이 꺼져 있으면 없음)
    const subs = this.deps.subscriptionPayments?.();
    let occ: OccurrenceLike[] = [];
    if (subs) {
      try {
        occ = (await subs.listOccurrences(userId, from, to)).filter((o) => o.status !== 'skipped');
      } catch {
        occ = [];
      }
    }
    // 결제됨인데 그 거래가 이미 다른 CSV 줄과 연결됐으면 후보에서 뺀다
    const linkedEntryIds = occ.map((o) => o.ledgerEntryId).filter((x): x is string => !!x);
    const takenByImport = new Set<string>();
    if (linkedEntryIds.length > 0) {
      const ph = linkedEntryIds.map((_, j) => `$${j + 2}`).join(',');
      const got = await this.db.query<{ id: string }>(
        `SELECT id FROM ledger_entries WHERE user_id = $1 AND import_key IS NOT NULL AND id IN (${ph})`,
        [userId, ...linkedEntryIds],
      );
      for (const g of got) takenByImport.add(g.id);
    }
    occ = occ.filter((o) => !o.ledgerEntryId || !takenByImport.has(o.ledgerEntryId));

    type Pair = { row: number; cand: ImportCandidate; eligible: boolean };
    const pairs: Pair[] = [];

    for (const r of valid) {
      const row = out[r.rowIndex]!;
      if (importedKeys.has(r.importKey)) {
        row.status = 'imported';
        row.defaultAction = 'skip';
        row.duplicate = true;
        continue;
      }
      const date = r.mapped.date!;
      const amount = r.mapped.amount!;
      const cur = r.mapped.currency ?? 'KRW';
      const desc = (r.mapped.description ?? '').trim();
      const cands: ImportCandidate[] = [];
      const eligibleIds = new Set<string>();

      for (const e of entryList) {
        // 수입/지출은 따지지 않는다 (예전 중복 규칙과 같음 — 파일의 부호 규칙이 달라도 같은 거래를 알아보게)
        if (e.currency !== cur || Math.abs(e.amount - amount) > 0.005) continue;
        const dd = Math.abs(daysBetweenStr(e.date, date));
        if (dd > 1) continue;
        const reasons = ['금액 같음'];
        if (e.type !== r.mapped.type) reasons.push('수입/지출 구분 다름');
        let score = 2;
        if (dd === 0) { score += 2; reasons.push('날짜 같음'); } else reasons.push('날짜 하루 차이');
        const sameDesc = e.description.trim() === desc;
        if (sameDesc) { score += 3; reasons.push('내용 같음'); } else if (nameMatches(desc, e.description)) { score += 1; reasons.push('내용 비슷함'); }
        if (e.source_key) reasons.push('구독 결제로 기록된 거래');
        const cand: ImportCandidate = {
          id: `entry:${e.id}`, kind: 'entry', entryId: e.id, sourceKey: e.source_key, serviceName: null, occurrenceStatus: null,
          date: e.date, amount: e.amount, currency: e.currency, description: e.description, score, reasons,
        };
        cands.push(cand);
        if (sameDesc && dd === 0) eligibleIds.add(cand.id);
      }

      if (r.mapped.type === 'expense') {
        for (const o of occ) {
          const dd = Math.abs(daysBetweenStr(o.dueDate, date));
          if (dd > 3) continue;
          const expAmount = o.paidAmount ?? o.expectedAmount;
          const expCur = o.paidCurrency ?? o.expectedCurrency;
          let amountOk = false;
          let amountExact = false;
          const reasons: string[] = [];
          if (expCur === cur) {
            amountExact = Math.abs(expAmount - amount) <= 0.005;
            amountOk = amountExact || Math.abs(expAmount - amount) <= Math.max(0.01, expAmount * 0.01);
            if (amountOk) reasons.push(amountExact ? '금액 같음' : '금액 거의 같음');
          } else if (this.deps.rates) {
            try {
              const c = await this.deps.rates.convert(expAmount, expCur, cur, o.dueDate);
              amountOk = Math.abs(c.amount - amount) <= c.amount * 0.07;
              if (amountOk) reasons.push(`${expCur} ${expAmount} ≈ ${cur} ${c.amount} (${c.quote.rateDate} 환율, 7% 안)`);
            } catch {
              amountOk = false;
            }
          }
          const named = nameMatches(desc, o.serviceName);
          if (!amountOk && !named) continue;
          if (!amountOk) reasons.push('금액 다름');
          let score = 0;
          if (named) { score += 3; reasons.unshift(`내용에 "${o.serviceName}"`); }
          if (amountExact) score += 2; else if (amountOk) score += 1;
          if (dd === 0) { score += 2; reasons.push('예정일과 같은 날'); } else reasons.push(`예정일과 ${dd}일 차이`);
          if (o.status === 'paid') reasons.push(o.ledgerEntryId ? '이미 결제됨 — 가계부 거래 있음' : '이미 결제됨');
          const id = o.ledgerEntryId ? `entry:${o.ledgerEntryId}` : `sub:${o.sourceKey}`;
          // 같은 거래가 이미 "거래 후보"로 들어 있으면 하나로 합친다 (구독 정보만 덧붙임)
          const dup = cands.find((c) => c.id === id);
          const cand: ImportCandidate = {
            id, kind: 'subscription', entryId: o.ledgerEntryId, sourceKey: o.sourceKey, serviceName: o.serviceName,
            occurrenceStatus: o.status, date: o.paidDate ?? o.dueDate, amount: expAmount, currency: expCur,
            description: o.serviceName, score: Math.max(score, dup?.score ?? 0), reasons: dup ? [...reasons, ...dup.reasons.filter((x) => !reasons.includes(x))] : reasons,
          };
          if (dup) cands.splice(cands.indexOf(dup), 1, cand);
          else cands.push(cand);
          if (named && amountOk) eligibleIds.add(id);
        }
      }

      cands.sort((a, b) => b.score - a.score);
      row.candidates = cands.slice(0, 5);
      if (row.candidates.length > 0) row.status = 'candidate';
      for (const c of row.candidates) pairs.push({ row: r.rowIndex, cand: c, eligible: eligibleIds.has(c.id) });
    }

    // 기본값: 확실한 짝만, 점수 높은 것부터, 한 후보에 한 줄
    const usedTargets = new Set<string>();
    const assigned = new Set<number>();
    pairs
      .filter((p) => p.eligible)
      .sort((a, b) => b.cand.score - a.cand.score || a.row - b.row)
      .forEach((p) => {
        if (assigned.has(p.row) || usedTargets.has(p.cand.id)) return;
        assigned.add(p.row);
        usedTargets.add(p.cand.id);
        const row = out[p.row]!;
        row.defaultAction = 'link';
        row.defaultTarget = p.cand.id;
        row.duplicate = true;
      });
    return out;
  }

  /**
   * CSV 파일(Buffer)을 파싱해 미리보기 결과를 반환한다.
   * mapping은 자동 감지하며 클라이언트가 덮어쓸 수 있다.
   */
  async importPreview(userId: string, fileBuffer: Buffer, overrideMapping?: ImportMapping, currencyHint?: string): Promise<ImportPreviewResult> {
    const parsed = await this.parseImport(userId, fileBuffer, overrideMapping, currencyHint);
    if (!parsed) {
      return {
        headers: [], rows: [], detectedMapping: { dateCol: '', amountCol: '' }, totalRows: 0,
        duplicateCount: 0, errorCount: 0, importedCount: 0, candidateCount: 0, subscriptionMatchCount: 0,
      };
    }
    const rows = await this.matchRows(userId, parsed.rows);
    return {
      headers: parsed.headers,
      rows,
      detectedMapping: parsed.mapping,
      totalRows: parsed.dataRows.length,
      duplicateCount: rows.filter((r) => r.duplicate).length,
      errorCount: rows.filter((r) => r.parseError).length,
      importedCount: rows.filter((r) => r.status === 'imported').length,
      candidateCount: rows.filter((r) => r.status === 'candidate').length,
      subscriptionMatchCount: rows.filter(
        (r) => r.defaultAction === 'link' && r.candidates.find((c) => c.id === r.defaultTarget)?.kind === 'subscription',
      ).length,
    };
  }

  /**
   * 미리보기에서 확정된 mapping·줄별 선택으로 가져온다.
   * decisions 가 없는 줄은 미리보기 기본값. skipDuplicates=false 면 "연결" 기본값을 "새 거래"로 (예전 동작).
   */
  async importCommit(
    userId: string,
    fileBuffer: Buffer,
    mapping: ImportMapping,
    skipDuplicates: boolean,
    decisions: ImportDecision[] = [],
  ): Promise<ImportCommitResult> {
    const result: ImportCommitResult = { inserted: 0, skippedDuplicates: 0, linked: 0, subscriptionMatched: 0, skipped: 0, errors: 0 };
    const parsed = await this.parseImport(userId, fileBuffer, mapping);
    if (!parsed) return result;
    const rows = await this.matchRows(userId, parsed.rows);
    const byRow = new Map(decisions.map((d) => [d.rowIndex, d]));

    // 선택 검사: 후보에 있는 것만, 한 후보에 한 줄
    const plan = rows.map((row) => {
      const d = byRow.get(row.rowIndex);
      let action = d?.action ?? row.defaultAction;
      let target = d ? d.target ?? null : row.defaultTarget;
      if (!d && !skipDuplicates && action === 'link' && row.status !== 'imported') { action = 'new'; target = null; }
      return { row, action, target };
    });
    const used = new Set<string>();
    for (const p of plan) {
      if (p.action !== 'link') continue;
      if (p.row.status === 'imported') { p.action = 'skip'; continue; }
      const cand = p.row.candidates.find((c) => c.id === p.target);
      if (!cand) throw new ImportDecisionError(`${p.row.rowIndex + 1}번째 줄: 연결할 대상이 후보에 없습니다.`);
      if (used.has(cand.id)) throw new ImportDecisionError(`${p.row.rowIndex + 1}번째 줄: 같은 거래에 두 줄을 연결할 수 없습니다.`);
      used.add(cand.id);
    }

    const now = new Date().toISOString();
    for (const { row, action, target } of plan) {
      if (row.parseError) { result.errors++; continue; }
      const m = row.mapped;
      if (!m.date || m.amount === undefined || !m.type) { result.errors++; continue; }
      if (row.status === 'imported') { result.skippedDuplicates++; continue; }
      if (action === 'skip') { result.skipped++; continue; }

      try {
        if (action === 'link') {
          const cand = row.candidates.find((c) => c.id === target)!;
          if (cand.entryId) {
            const upd = await this.db.query<{ id: string }>(
              `UPDATE ledger_entries SET import_key = $1, updated_at = $2 WHERE id = $3 AND user_id = $4 AND import_key IS NULL RETURNING id`,
              [row.importKey, now, cand.entryId, userId],
            );
            if (upd.length === 0) { result.errors++; continue; }
            result.linked++;
            result.skippedDuplicates++;
            if (cand.kind === 'subscription') result.subscriptionMatched++;
            continue;
          }
          // 아직 가계부 거래가 없는 구독 결제 → CSV 거래를 그 결제의 거래로 한 건 만든다 (구독 쪽은 결제됨)
          const entryId = await this.insertImported(userId, m, row.importKey, cand.sourceKey, `구독 결제 · ${cand.serviceName ?? ''} (예정일 ${cand.sourceKey?.slice(-10) ?? ''})`);
          if (!entryId) { result.skippedDuplicates++; continue; }
          result.inserted++;
          result.subscriptionMatched++;
          await this.deps.emit?.('ledger:subscription-matched', {
            sourceKey: cand.sourceKey, userId, entryId, date: m.date, amount: m.amount, currency: m.currency ?? 'KRW',
          }).catch(() => undefined);
          continue;
        }
        const entryId = await this.insertImported(userId, m, row.importKey, null, m.notes ?? null);
        if (entryId) result.inserted++;
        else result.skippedDuplicates++;
      } catch {
        result.errors++;
      }
    }
    return result;
  }

  /** CSV 줄 한 건 넣기. 같은 지문·같은 연결 키가 이미 있으면 null (만들지 않음) */
  private async insertImported(
    userId: string,
    m: ImportPreviewRow['mapped'],
    importKey: string,
    sourceKey: string | null,
    notes: string | null,
  ): Promise<string | null> {
    let categoryId: string | null = null;
    if (m.categoryName) {
      const cats = await this.db.query<{ id: string }>(
        `SELECT id FROM ledger_categories WHERE user_id = $1 AND name = $2 LIMIT 1`,
        [userId, m.categoryName],
      );
      categoryId = cats[0]?.id ?? null;
    }
    let paymentMethodId: string | null = null;
    if (m.paymentMethodName) {
      const pms = await this.db.query<{ id: string }>(
        `SELECT id FROM ledger_payment_methods WHERE user_id = $1 AND name = $2 LIMIT 1`,
        [userId, m.paymentMethodName],
      );
      paymentMethodId = pms[0]?.id ?? null;
    }
    const ins = await this.db.query<{ id: string }>(
      `INSERT INTO ledger_entries
         (user_id, date, amount, currency, type, category_id, description, payment_method_id, notes, import_key, source_key, tags)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [userId, m.date, m.amount, m.currency ?? 'KRW', m.type, categoryId, m.description ?? '', paymentMethodId, notes, importKey, sourceKey, m.tags?.join(',') ?? null],
    );
    if (ins[0]) return ins[0].id;
    if (sourceKey) {
      // 같은 구독 결제 거래가 먼저 생김(결제됨을 그사이 누름) → 그 거래에 이 줄을 연결
      await this.db.query(
        `UPDATE ledger_entries SET import_key = $1 WHERE user_id = $2 AND source_key = $3 AND import_key IS NULL`,
        [importKey, userId, sourceKey],
      );
    }
    return null;
  }

  // ── 다른 모듈 결제와 연결 (단계 14) ───────────────────────────
  //
  // 'subscription:payment' 이벤트(사용자가 "결제됨"을 누름)를 받아서 sourceKey 로 한 건만 만든다.
  // 이미 그 키의 거래가 있으면 그대로 돌려준다 → 재전송·재실행·두 번 누름에도 한 건.

  async recordExternalPayment(p: {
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
  }): Promise<{ entryId: string; created: boolean; linked: boolean }> {
    const find = async () =>
      (await this.db.query<{ id: string }>(`SELECT id FROM ledger_entries WHERE user_id = $1 AND source_key = $2`, [p.userId, p.sourceKey]))[0];
    const existing = await find();
    if (existing) return { entryId: existing.id, created: false, linked: false };

    const now = new Date().toISOString();
    if (p.linkEntryId) {
      const upd = await this.db.query<{ id: string; currency: string; settled_amount: string | number | null }>(
        `UPDATE ledger_entries SET source_key = $1, updated_at = $2
         WHERE id = $3 AND user_id = $4 AND source_key IS NULL AND type = 'expense' RETURNING id, currency, settled_amount`,
        [p.sourceKey, now, p.linkEntryId, p.userId],
      );
      if (upd[0]) {
        // 기존 거래에 실제 청구 금액이 없으면 확인 창에 적은 것을 채운다 (있으면 거래 쪽 값을 그대로 둠)
        if (upd[0].settled_amount == null && typeof p.settledAmount === 'number' && p.settledAmount > 0) {
          const st = await this.settledFor(p.userId, upd[0].currency, p.settledAmount, p.settledCurrency ?? null);
          if (st.amount != null) {
            await this.db.query(`UPDATE ledger_entries SET settled_amount = $1, settled_currency = $2 WHERE id = $3`, [st.amount, st.currency, upd[0].id]);
          }
        }
        return { entryId: upd[0].id, created: false, linked: true };
      }
      const again = await find();
      if (again) return { entryId: again.id, created: false, linked: false };
      const target = await this.getEntry(p.userId, p.linkEntryId);
      if (!target) throw new Error('연결할 가계부 거래를 찾을 수 없습니다.');
      if (target.type !== 'expense') throw new Error('지출 거래에만 연결할 수 있습니다.');
      throw new Error('이 거래는 이미 다른 결제에 연결돼 있습니다.');
    }

    const settled =
      typeof p.settledAmount === 'number' && p.settledAmount > 0
        ? await this.settledFor(p.userId, p.currency, p.settledAmount, p.settledCurrency ?? null)
        : { amount: null, currency: null };
    const ins = await this.db.query<{ id: string }>(
      `INSERT INTO ledger_entries (user_id, date, amount, currency, type, description, notes, source_key, settled_amount, settled_currency)
       VALUES ($1,$2,$3,$4,'expense',$5,$6,$7,$8,$9)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        p.userId, p.date, p.amount, p.currency.toUpperCase(), p.serviceName,
        `구독 결제${p.dueDate ? ` (예정일 ${p.dueDate})` : ''}`, p.sourceKey, settled.amount, settled.currency,
      ],
    );
    if (ins[0]) return { entryId: ins[0].id, created: true, linked: false };
    // 동시에 들어온 같은 결제가 먼저 만듦
    const raced = await find();
    if (raced) return { entryId: raced.id, created: false, linked: false };
    throw new Error('가계부 거래를 만들지 못했습니다.');
  }

  /** 결제 확인 창의 "기존 거래에 연결" 후보: 지출, 날짜 ±days, 금액 10% 안 (다른 통화는 환산해서) */
  async linkCandidates(
    userId: string,
    q: { date: string; amount: number; currency: string; days?: number },
  ): Promise<Array<{ entryId: string; date: string; amount: number; currency: string; description: string; sourceKey: string | null }>> {
    const days = q.days ?? 5;
    const rows = await this.db.query<{ id: string; date: string | Date; amount: string | number; currency: string; description: string; source_key: string | null }>(
      `SELECT id, date, amount, currency, description, source_key FROM ledger_entries
       WHERE user_id = $1 AND type = 'expense' AND date >= $2 AND date <= $3
       ORDER BY date`,
      [userId, addDaysStr(q.date, -days), addDaysStr(q.date, days)],
    );
    const out: Array<{ entryId: string; date: string; amount: number; currency: string; description: string; sourceKey: string | null; gap: number }> = [];
    for (const r of rows) {
      const amount = Number(r.amount);
      let expected = q.amount;
      if (r.currency !== q.currency.toUpperCase()) {
        if (!this.deps.rates) continue;
        try {
          expected = (await this.deps.rates.convert(q.amount, q.currency, r.currency, q.date)).amount;
        } catch {
          continue;
        }
      }
      const gap = Math.abs(amount - expected) / Math.max(expected, 0.01);
      if (gap > 0.1) continue;
      out.push({ entryId: r.id, date: normalizeDate(r.date), amount, currency: r.currency, description: r.description, sourceKey: r.source_key, gap });
    }
    out.sort((a, b) => a.gap - b.gap || Math.abs(daysBetweenStr(a.date, q.date)) - Math.abs(daysBetweenStr(b.date, q.date)));
    return out.slice(0, 10).map(({ gap: _gap, ...rest }) => rest);
  }

  // ── 영수증 첨부 ──────────────────────────────────────────────
  //
  // 새 영수증은 Core 파일 저장소에 쓴다 — 어느 저장소(로컬·NAS·S3)인지는 관리자 규칙이 정하고,
  // receipt_path에는 저장소가 돌려준 ref('file:<uuid>')만 넣는다. 6단계 키('uploads/ledger/receipts/<파일>')도
  // 저장소가 'local' 파일로 읽는다. 예전 위치 키('data/ledger/receipts/…')는 이 모듈이 읽기만 한다.
  // 저장소에 연결하지 못하면 그 요청만 실패하고(StorageUnavailableError — 라우터가 503), DB는 그대로다.

  async uploadReceipt(
    userId: string,
    entryId: string,
    fileBuffer: Buffer,
    originalName: string,
  ): Promise<LedgerEntry | null> {
    const entry = await this.getEntry(userId, entryId);
    if (!entry) return null;

    // 새 파일을 먼저 저장하고 DB를 바꾼 뒤, 예전 파일을 정리한다.
    const { ref } = await this.files.put('ledger', 'receipt', { data: fileBuffer, originalName });
    const now = new Date().toISOString();
    try {
      await this.db.query(
        `UPDATE ledger_entries SET receipt_path = $1, updated_at = $2 WHERE id = $3 AND user_id = $4`,
        [ref, now, entryId, userId],
      );
    } catch (err) {
      await this.files.remove(ref).catch(() => undefined);
      throw err;
    }

    // 이전 영수증 정리 — 저장소 파일만 지운다 (예전 위치 파일은 남김). 저장소가 끊겨 못 지우면 남겨 둔다.
    if (entry.receiptPath && entry.receiptPath !== ref && this.files.isManagedRef(entry.receiptPath)) {
      await this.files.remove(entry.receiptPath).catch(() => undefined);
    }

    return this.getEntry(userId, entryId);
  }

  async deleteReceipt(userId: string, entryId: string): Promise<LedgerEntry | null> {
    const entry = await this.getEntry(userId, entryId);
    if (!entry) return null;
    if (!entry.receiptPath) return entry;

    // 저장소 파일을 먼저 지운다 — 저장소에 연결하지 못하면 여기서 실패하고 연결은 그대로 남는다(다시 시도).
    // 예전 위치(실행 폴더/data/ledger/receipts) 파일은 원본 보존을 위해 남겨 두고 연결만 끊는다.
    if (this.files.isManagedRef(entry.receiptPath)) {
      await this.files.remove(entry.receiptPath);
    }

    const now = new Date().toISOString();
    await this.db.query(
      `UPDATE ledger_entries SET receipt_path = NULL, updated_at = $1 WHERE id = $2 AND user_id = $3`,
      [now, entryId, userId],
    );

    return this.getEntry(userId, entryId);
  }

  /** 영수증 내용 (없으면 null). 저장소에 연결하지 못하면 StorageUnavailableError. */
  async getReceipt(userId: string, entryId: string): Promise<{ data: Buffer; extension: string } | null> {
    const entry = await this.getEntry(userId, entryId);
    if (!entry?.receiptPath) return null;
    const ref = entry.receiptPath;
    if (this.files.isManagedRef(ref)) {
      try {
        const { data, location } = await this.files.read(ref);
        return { data, extension: extensionOf(location.key) };
      } catch (err) {
        if ((err as Error).name === 'StorageNotFoundError') return null;
        throw err;
      }
    }
    const legacy = this.receipts.existingPath(ref);
    if (!legacy) return null;
    return { data: await fs.promises.readFile(legacy), extension: extensionOf(legacy) };
  }

  // ── 통계 ──────────────────────────────────────────────────────
  //
  // 합계 통화(currency, 보통 표시 통화)로 더한다. 다른 통화 거래는 **거래일 환율**(ECB, Frankfurter — 저장해 두고 다시 씀)로
  // 환산하고, 쓴 환율을 conversions 에 남긴다. 환산하지 못한 거래는 합계에 넣지 않고 unconverted 로 따로 보여 준다
  // (다른 통화를 그냥 더하지 않음).

  async getSummary(userId: string, year: number, month: number, opts: { currency?: string } = {}): Promise<LedgerSummary> {
    const target = (opts.currency ?? (await this.defaultCurrency(userId))).toUpperCase();
    const from = `${year}-${String(month).padStart(2, '0')}-01`;
    const toYear = month === 12 ? year + 1 : year;
    const toMonth = month === 12 ? 1 : month + 1;
    const to = `${toYear}-${String(toMonth).padStart(2, '0')}-01`;

    const rows = await this.db.query<{
      type: string;
      category_id: string | null;
      category_name: string | null;
      amount: string | number;
      currency: string;
      date: string | Date;
      settled_amount: string | number | null;
      settled_currency: string | null;
    }>(
      `SELECT e.type, e.category_id, c.name AS category_name, e.amount, e.currency, e.date,
              e.settled_amount, e.settled_currency
       FROM ledger_entries e
       LEFT JOIN ledger_categories c ON c.id = e.category_id
       WHERE e.user_id = $1 AND e.date >= $2 AND e.date < $3`,
      [userId, from, to],
    );

    const [latest] = await this.db.query<{ date: string | Date | null }>('SELECT MAX(date) AS date FROM ledger_entries WHERE user_id = $1', [userId]);

    let totalIncome = 0;
    let totalExpense = 0;
    const cats = new Map<string, CategoryStat>();
    const byCurrency = new Map<string, { currency: string; income: number; expense: number; count: number }>();
    const unconverted = new Map<string, { currency: string; income: number; expense: number; count: number }>();
    const conv = new Map<string, LedgerSummary['conversions'][number]>();
    const settledStats = new Map<string, LedgerSummary['settled'][number]>();

    for (const r of rows) {
      const amount = Number(r.amount);
      const currency = (r.currency ?? 'KRW').toUpperCase();
      const type = r.type as 'income' | 'expense';
      const bc = byCurrency.get(currency) ?? { currency, income: 0, expense: 0, count: 0 };
      bc[type] += amount;
      bc.count += 1;
      byCurrency.set(currency, bc);

      let value: number | null = currency === target ? amount : null;
      if (value === null) {
        const hasSettled = r.settled_amount != null && !!r.settled_currency;
        const c = await this.valueIn(
          {
            amount,
            currency,
            date: normalizeDate(r.date),
            settledAmount: hasSettled ? Number(r.settled_amount) : null,
            settledCurrency: hasSettled ? String(r.settled_currency).toUpperCase() : null,
          },
          target,
        );
        if (c) {
          value = c.amount;
          if (c.kind === 'settled') {
            const st = settledStats.get(currency) ?? { from: currency, to: target, count: 0, original: 0, amount: 0 };
            st.count += 1;
            st.original += amount;
            st.amount += c.amount;
            settledStats.set(currency, st);
          } else {
            // 기준 환율로 환산한 것 (실제 청구 금액을 다른 통화로 적었으면 그 통화에서)
            const from = c.kind === 'settled-rate' ? String(r.settled_currency).toUpperCase() : currency;
            const k = `${from}>${target}`;
            const x = conv.get(k) ?? {
              from, to: target, count: 0, minRate: c.rate, maxRate: c.rate,
              fromDate: c.rateDate, toDate: c.rateDate, source: c.source,
            };
            x.count += 1;
            x.minRate = Math.min(x.minRate, c.rate);
            x.maxRate = Math.max(x.maxRate, c.rate);
            if (c.rateDate < x.fromDate) x.fromDate = c.rateDate;
            if (c.rateDate > x.toDate) x.toDate = c.rateDate;
            conv.set(k, x);
          }
        }
      }
      if (value === null) {
        const u = unconverted.get(currency) ?? { currency, income: 0, expense: 0, count: 0 };
        u[type] += amount;
        u.count += 1;
        unconverted.set(currency, u);
        continue;
      }
      if (type === 'income') totalIncome += value;
      else totalExpense += value;
      // 지운 카테고리의 거래는 모두 한 묶음("미분류")으로
      const categoryId = r.category_name === null ? null : r.category_id;
      const key = `${type}|${categoryId ?? ''}`;
      const s = cats.get(key) ?? { categoryId, categoryName: r.category_name, type, total: 0, count: 0 };
      s.total += value;
      s.count += 1;
      cats.set(key, s);
    }

    const round = (n: number) => roundMoney(n, target);
    return {
      year,
      month,
      currency: target,
      totalIncome: round(totalIncome),
      totalExpense: round(totalExpense),
      balance: round(totalIncome - totalExpense),
      entryCount: rows.length,
      byCategory: [...cats.values()].map((c) => ({ ...c, total: round(c.total) })),
      byCurrency: [...byCurrency.values()],
      conversions: [...conv.values()],
      settled: [...settledStats.values()].map((x) => ({ ...x, original: roundMoney(x.original, x.from), amount: round(x.amount) })),
      unconverted: [...unconverted.values()],
      latestDate: latest?.date ? normalizeDate(latest.date) : null,
    };
  }
}

// ── 날짜·이름 도우미 ──────────────────────────────────────────

function addDaysStr(s: string, n: number): string {
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) + n * 86_400_000);
  return t.toISOString().slice(0, 10);
}

function daysBetweenStr(a: string, b: string): number {
  const p = (s: string) => {
    const [y, m, d] = s.split('-').map(Number);
    return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
  };
  return Math.round((p(b) - p(a)) / 86_400_000);
}

function roundMoney(n: number, currency: string): number {
  const f = currency === 'KRW' || currency === 'JPY' ? 1 : 100;
  return Math.round(n * f) / f;
}

/** 내용에 서비스 이름이 들어 있는지 (대소문자·공백·기호 무시, 3글자 이상일 때만) */
function nameMatches(description: string, name: string): boolean {
  const n = (v: string) => v.toLowerCase().replace(/[\s.\-_*·()/]+/g, '');
  const a = n(description);
  const b = n(name);
  if (b.length < 2 || a.length < 2) return false;
  return a.includes(b) || (a.length >= 3 && b.includes(a));
}
