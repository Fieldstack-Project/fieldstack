// ── Ledger 모듈 공통 타입 ──────────────────────────────────────

export type EntryType = 'income' | 'expense';
export type CategoryType = 'income' | 'expense' | 'both';
export type PaymentMethodType = 'cash' | 'credit_card' | 'debit_card' | 'transfer' | 'other';

// ── 카테고리 ──────────────────────────────────────────────────

export interface LedgerCategory {
  id: string;
  userId: string;
  name: string;
  type: CategoryType;
  color: string | null;
  icon: string | null;
  isDefault: boolean;
  budgetLimit: number | null;
  createdAt: string;
}

export interface CreateCategoryDto {
  name: string;
  type: CategoryType;
  color?: string;
  icon?: string;
  budgetLimit?: number | null;
}

// ── 결제 수단 ─────────────────────────────────────────────────

export interface LedgerPaymentMethod {
  id: string;
  userId: string;
  name: string;
  type: PaymentMethodType;
  isDefault: boolean;
  createdAt: string;
}

export interface CreatePaymentMethodDto {
  name: string;
  type: PaymentMethodType;
}

// ── 가계부 항목 ───────────────────────────────────────────────

export interface LedgerEntry {
  id: string;
  userId: string;
  date: string;           // ISO 날짜 문자열 (YYYY-MM-DD)
  amount: number;         // 양수 (type으로 수입/지출 구분), 원통화 금액
  /** 원통화 (KRW·USD·EUR·JPY·GBP) */
  currency: string;
  type: EntryType;
  categoryId: string | null;
  categoryName: string | null;
  description: string;
  paymentMethodId: string | null;
  paymentMethodName: string | null;
  notes: string | null;
  tags: string[];
  receiptPath: string | null;
  /** 다른 모듈 결제와의 연결 (예: 'subscription:<id>:<예정일>') */
  sourceKey: string | null;
  /** CSV 에서 가져온 줄의 지문 (같은 줄을 다시 가져오지 않게) */
  importKey: string | null;
  /** 실제 청구된 금액 (해외 결제 — 카드사 환율·수수료 포함, 보통 표시 통화). 없으면 null */
  settledAmount: number | null;
  /** settledAmount 의 통화 (원통화와 다름) */
  settledCurrency: string | null;
  /** 표시 통화로 바꾼 값 (요청에 currency 를 줬고 원통화가 다를 때만) */
  converted?: EntryConversion | null;
  createdAt: string;
  updatedAt: string;
}

export interface EntryConversion {
  amount: number;
  currency: string;
  /** settled: 실제 청구 금액을 그대로 씀 / rate: 기준 환율 환산 / settled-rate: 실제 청구 금액(다른 통화)을 기준 환율로 환산 */
  kind: 'settled' | 'rate' | 'settled-rate';
  /** 원통화(실제 청구 금액이면 그 통화) 1 단위당 표시 통화 */
  rate: number;
  rateDate: string;
  source: string;
}

export interface CreateEntryDto {
  date: string;
  amount: number;
  currency?: string;
  type: EntryType;
  categoryId?: string;
  description: string;
  paymentMethodId?: string;
  notes?: string;
  tags?: string[];
  /** 실제 청구된 금액 (선택, null 이면 지움). 원통화와 같은 통화면 무시 */
  settledAmount?: number | null;
  /** 실제 청구 금액의 통화 (없으면 표시 통화) */
  settledCurrency?: string;
}

/** 빠진 칸은 그대로 두고, null 이면 비운다 */
export interface UpdateEntryDto extends Partial<Omit<CreateEntryDto, 'categoryId' | 'paymentMethodId' | 'notes'>> {
  categoryId?: string | null;
  paymentMethodId?: string | null;
  notes?: string | null;
}

// ── 통계 ──────────────────────────────────────────────────────

export interface LedgerSummary {
  year: number;
  month: number;
  /** 합계 통화 (표시 통화). 다른 통화 거래는 거래일 환율로 환산해 더한다 */
  currency: string;
  totalIncome: number;
  totalExpense: number;
  balance: number;
  entryCount: number;
  byCategory: CategoryStat[];
  /** 원통화별 합계 (환산 전) */
  byCurrency: Array<{ currency: string; income: number; expense: number; count: number }>;
  /** 쓴 환율 (원통화마다: 기준일 범위·환율 범위·건수) */
  conversions: Array<{ from: string; to: string; count: number; minRate: number; maxRate: number; fromDate: string; toDate: string; source: string }>;
  /** 실제 청구 금액을 그대로 쓴 거래 (원통화별: 건수·원금액·청구 금액) */
  settled: Array<{ from: string; to: string; count: number; original: number; amount: number }>;
  /** 환산하지 못해 합계에 넣지 않은 거래 (원통화별) */
  unconverted: Array<{ currency: string; income: number; expense: number; count: number }>;
  /** 이 달과 상관없이 가장 늦은 거래 날짜 (없으면 null) — 앞날 거래가 있는 달까지 넘겨 볼 수 있게 */
  latestDate: string | null;
}

export interface CategoryStat {
  categoryId: string | null;
  categoryName: string | null;
  type: EntryType;
  total: number;
  count: number;
}

// ── CSV 가져오기 ──────────────────────────────────────────────

/** CSV 줄이 이미 있는 것과 같은지 — 후보 */
export interface ImportCandidate {
  /** 'entry:<uuid>' 또는 'sub:<sourceKey>' */
  id: string;
  kind: 'entry' | 'subscription';
  entryId: string | null;
  sourceKey: string | null;
  serviceName: string | null;
  /** 구독 결제 상태 (upcoming·due·paid) */
  occurrenceStatus: string | null;
  date: string;
  amount: number;
  currency: string;
  description: string;
  score: number;
  reasons: string[];
}

export type ImportAction = 'new' | 'skip' | 'link';

export interface ImportPreviewRow {
  rowIndex: number;
  raw: Record<string, string>;
  /** 줄 지문 (줄 전체 내용 + 같은 내용 줄의 순번) */
  importKey: string;
  /** new: 새 거래 / imported: 이미 가져온 줄 / candidate: 같을 수 있는 거래가 있음(사용자가 고름) */
  status: 'new' | 'imported' | 'candidate';
  candidates: ImportCandidate[];
  defaultAction: ImportAction;
  defaultTarget: string | null;
  mapped: {
    date?: string;
    amount?: number;
    currency?: string;
    type?: EntryType;
    description?: string;
    categoryName?: string;
    paymentMethodName?: string;
    notes?: string;
    tags?: string[];
  };
  duplicate: boolean;
  parseError?: string;
}

export interface ImportMapping {
  dateCol: string;
  /** 금액 열 (입금·출금이 따로면 입금 열) */
  amountCol: string;
  /** 출금 열 (입금·출금이 따로인 은행 파일) — 값이 있으면 지출 */
  outAmountCol?: string;
  /** 수입/지출 구분 열. 없으면 fixedType 사용 */
  typeCol?: string;
  /** typeCol의 값 중 수입으로 판정할 값들 (없으면 입금·수입·CR·income) */
  incomeValues?: string[];
  /** 전체 고정 타입 — 있으면 다른 판정보다 먼저 */
  fixedType?: EntryType;
  descriptionCol?: string;
  categoryCol?: string;
  paymentMethodCol?: string;
  notesCol?: string;
  /** 태그 열 (앱에서 내보낸 파일 — `|` 로 이어 적음) */
  tagsCol?: string;
  /** 금액 부호로 수입/지출 구분 (양수=수입, 음수=지출) — fixedType·typeCol이 없을 때 */
  amountSignDeterminesType?: boolean;
  /** 줄마다 통화가 적힌 열 (앱에서 내보낸 파일). 비었거나 모르는 값이면 파일 통화 */
  currencyCol?: string;
  /** 파일 전체 통화 (없으면 표시 통화 → KRW) */
  currency?: string;
}

export interface ImportDecision {
  rowIndex: number;
  action: ImportAction;
  /** link 일 때 후보 id */
  target?: string;
}

export interface ImportPreviewResult {
  headers: string[];
  rows: ImportPreviewRow[];
  detectedMapping: ImportMapping;
  totalRows: number;
  /** 새로 만들지 않을 줄 (이미 가져옴 + 기본으로 기존 거래에 연결) */
  duplicateCount: number;
  errorCount: number;
  importedCount: number;
  candidateCount: number;
  /** 기본으로 구독 결제에 맞춘 줄 */
  subscriptionMatchCount: number;
}

export interface ImportCommitResult {
  inserted: number;
  /** 새로 만들지 않은 줄 (이미 가져옴 + 기존 거래에 연결) */
  skippedDuplicates: number;
  /** 기존 거래에 연결한 줄 (skippedDuplicates 안에 포함) */
  linked: number;
  /** 구독 결제에 맞춘 줄 */
  subscriptionMatched: number;
  /** 사용자가 건너뛰기로 고른 줄 */
  skipped: number;
  errors: number;
}

// ── API 공통 응답 ─────────────────────────────────────────────

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}
