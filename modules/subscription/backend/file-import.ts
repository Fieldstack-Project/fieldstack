/**
 * 구독 데이터 가져오기 — CSV / XLSX 파싱
 *
 * 지원 포맷:
 *   - .csv (UTF-8 BOM, EUC-KR 자동 감지 / 쉼표·탭·세미콜론·세로줄 구분자 자동 감지) — csv-parse
 *   - .xlsx (첫 번째 시트) — read-excel-file
 *
 * 지원하지 않는 포맷:
 *   - 예전 엑셀 형식 .xls (BIFF) — 엑셀에서 .xlsx로 저장해서 올리도록 안내한다.
 *
 * 컬럼 헤더는 한국어·영어 모두 인식.
 */

import { parse as parseCsv } from 'csv-parse/sync';

export type BillingCycle = 'monthly' | 'yearly';
export type Currency = 'KRW' | 'USD' | 'EUR' | 'JPY' | 'GBP';

export interface ImportRow {
  serviceName: string;
  currentAmount: number;
  currency: Currency;
  billingCycle: BillingCycle;
  billingDay: number;
  startedAt?: string;
  category?: string;
  url?: string;
}

export interface ImportError {
  row: number;
  message: string;
}

export interface ImportResult {
  rows: ImportRow[];
  errors: ImportError[];
}

/** 파일 자체를 읽을 수 없을 때 (지원하지 않는 형식, 깨진 파일). 라우트는 400으로 응답한다. */
export class ImportFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportFileError';
  }
}

export const XLS_NOT_SUPPORTED_MESSAGE =
  '예전 엑셀 형식(.xls)은 지원하지 않습니다. 엑셀에서 "다른 이름으로 저장 → Excel 통합 문서(.xlsx)"로 저장한 뒤 올려 주세요. CSV로 저장해도 됩니다.';

type Cell = string | number | boolean | Date;
type RawRow = Record<string, Cell | undefined>;

// ── 헤더 매핑 ──────────────────────────────────────────────────

const FIELD_ALIASES: Record<keyof ImportRow, string[]> = {
  serviceName:    ['서비스명', '서비스', 'servicename', 'service', 'name'],
  currentAmount:  ['금액', '가격', 'amount', 'price', 'currentamount'],
  currency:       ['통화', 'currency'],
  billingCycle:   ['결제주기', '주기', 'billingcycle', 'cycle'],
  billingDay:     ['결제일', '결제 일', 'billingday', 'day'],
  startedAt:      ['구독시작일', '시작일', 'startedat', 'started', 'start'],
  category:       ['카테고리', 'category'],
  url:            ['url', 'URL', '주소'],
};

function findCol(headers: string[], field: keyof ImportRow): string | undefined {
  const aliases = FIELD_ALIASES[field];
  const lower = headers.map((h) => h.trim().toLowerCase().replace(/\s/g, ''));
  for (const alias of aliases) {
    const idx = lower.indexOf(alias.toLowerCase().replace(/\s/g, ''));
    if (idx !== -1) return headers[idx];
  }
  return undefined;
}

// ── 값 파싱 ────────────────────────────────────────────────────

const CURRENCY_ALIASES: Record<Currency, string[]> = {
  KRW: ['krw', '₩', '원', '원화'],
  USD: ['usd', '$', 'us$', '달러'],
  EUR: ['eur', '€', '유로'],
  JPY: ['jpy', '¥', '엔', '엔화'],
  GBP: ['gbp', '£', '파운드'],
};

const CYCLE_ALIASES: Record<BillingCycle, string[]> = {
  monthly: ['monthly', 'month', '월간', '월', '매월', '매달', '월결제', '1개월', '한달'],
  yearly: ['yearly', 'year', 'annual', 'annually', '연간', '년간', '연', '년', '매년', '연결제', '년결제', '1년', '12개월'],
};

/** 아는 이름이면 그 값, 모르면 null — 조용히 원화·월 결제로 넣지 않고 그 행을 오류로 알린다 */
function lookup<K extends string>(aliases: Record<K, string[]>, raw: string): K | null {
  const v = raw.replace(/\s/g, '').toLowerCase();
  return (Object.keys(aliases) as K[]).find((k) => aliases[k].includes(v)) ?? null;
}

/** 금액 칸에 함께 적힌 통화: "$10.99" · "9,900원" · "10.99 USD" (없으면 null) */
function currencyInAmount(raw: Cell | undefined): Currency | null {
  const mark = String(raw ?? '').replace(/[\d.,\s+-]/g, '');
  return mark ? lookup(CURRENCY_ALIASES, mark) : null;
}

function parseAmount(raw: Cell | undefined): number | null {
  if (typeof raw === 'number') return isFinite(raw) ? raw : null;
  // 앞에 붙은 통화 기호(예: $10.99)는 떼고 읽는다.
  const s = String(raw).trim().replace(/,/g, '').replace(/^[$₩€¥£]\s*/, '');
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
}

function parseDay(raw: Cell | undefined): number | null {
  const n = typeof raw === 'number' ? raw : parseInt(String(raw).trim());
  if (isNaN(n) || n < 1 || n > 31) return null;
  return n;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

// ── 날짜 ───────────────────────────────────────────────────────
// 가계부 CSV(modules/ledger/backend/csv-import.ts의 dateError·parseDate)와 같은 기준.
// 모듈끼리 import할 수 없어 같은 규칙을 여기에 둔다.

/** 그 달의 마지막 날 (윤년 포함) */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 연도가 앞에 오는 날짜를 읽는다: 2026-04-19 · 2026.04.19 · 2026/4/9 · 2026. 04. 19. · 20260419 (뒤에 시간이 붙어도 됨) */
function readYearFirst(raw: string): { year: number; month: number; day: number } | null {
  const t = raw.trim();
  const m =
    /^(\d{4})(\d{2})(\d{2})(?:$|[^\d])/.exec(t) ??
    /^(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})(?:$|[^\d])/.exec(t);
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function isEmptyCell(raw: Cell | undefined): raw is undefined {
  return raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
}

/**
 * 시작일이 왜 안 읽히는지 (미리보기 행 오류 문구). 비어 있거나 읽히면 null.
 * - 연도가 앞에 오지 않는 날짜(미국식 04/19/2026, 19.04.2026 등)는 달·일 순서를 알 수 없어 읽지 않는다
 *   — 조용히 틀린 날짜로 넣지 않게 (예전에는 숫자만 모아 04192026 → "0419-20-26"으로 읽었음).
 * - 달은 1~12, 일은 1~그 달의 말일 (2026-02-30, 2026-13-01은 오류)
 */
export function startDateError(raw: Cell | undefined): string | null {
  if (isEmptyCell(raw)) return null;
  // 엑셀의 날짜 서식 셀은 날짜로 읽힌다 (read-excel-file은 UTC 자정으로 돌려준다).
  if (raw instanceof Date) return isNaN(raw.getTime()) ? `시작일 파싱 실패: "${String(raw)}"` : null;
  const t = String(raw).trim();
  if (/^\d{1,2}\s*[-./]\s*\d{1,2}\s*[-./]\s*\d{4}(?:$|[^\d])/.test(t)) {
    return `시작일 형식을 알 수 없음: "${t}" — 연도가 앞에 오는 날짜(예: 2026-04-19)만 읽습니다. 월/일/연도(04/19/2026)나 일.월.연도는 달·일 순서를 알 수 없어 읽지 않습니다`;
  }
  const d = readYearFirst(t);
  if (!d) return `시작일 파싱 실패: "${t}"`;
  if (d.month < 1 || d.month > 12) return `시작일 범위 오류: "${t}" — 달은 1~12여야 합니다`;
  const last = daysInMonth(d.year, d.month);
  if (d.day < 1 || d.day > last) return `시작일 범위 오류: "${t}" — ${d.year}년 ${d.month}월은 1~${last}일입니다`;
  return null;
}

/** 시작일 → YYYY-MM-DD (비어 있거나 읽을 수 없으면 undefined — 읽을 수 없는 이유는 startDateError) */
function parseDate(raw: Cell | undefined): string | undefined {
  if (isEmptyCell(raw) || startDateError(raw) !== null) return undefined;
  if (raw instanceof Date) {
    return `${raw.getUTCFullYear()}-${pad2(raw.getUTCMonth() + 1)}-${pad2(raw.getUTCDate())}`;
  }
  const d = readYearFirst(String(raw))!;
  return `${String(d.year).padStart(4, '0')}-${pad2(d.month)}-${pad2(d.day)}`;
}

// ── CSV 디코딩 ─────────────────────────────────────────────────

function decodeBuffer(buf: Buffer): string {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf-8');
  }
  const asUtf8 = buf.toString('utf-8');
  if (!asUtf8.includes('�')) return asUtf8;
  try {
    const decoder = new TextDecoder('euc-kr', { fatal: true });
    return decoder.decode(buf);
  } catch {
    return asUtf8;
  }
}

/** 첫 줄(따옴표 밖)에서 가장 많이 쓰인 구분자를 고른다. 같으면 쉼표. */
function guessDelimiter(text: string): string {
  const candidates = [',', '\t', ';', '|'];
  const counts = new Map(candidates.map((c) => [c, 0]));
  let inQuotes = false;
  for (const ch of text) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === '\n' || ch === '\r')) break;
    else if (!inQuotes && counts.has(ch)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let best = ',';
  for (const c of candidates) {
    if ((counts.get(c) ?? 0) > (counts.get(best) ?? 0)) best = c;
  }
  return best;
}

// ── 파일 → 행 배열 ─────────────────────────────────────────────

type Grid = (Cell | null | undefined)[][];

function readCsvGrid(buf: Buffer): Grid {
  const text = decodeBuffer(buf);
  try {
    return parseCsv(text, {
      delimiter: guessDelimiter(text),
      relax_column_count: true,
      relax_quotes: true,
      skip_empty_lines: false,
    }) as string[][];
  } catch (err) {
    throw new ImportFileError(`CSV 파일을 읽지 못했습니다: ${(err as Error).message}`);
  }
}

async function readXlsxGrid(buf: Buffer): Promise<Grid> {
  // read-excel-file은 ESM/CJS를 모두 제공한다. 모듈 백엔드가 CJS로 빌드되므로 동적 import로 불러온다.
  const { readSheet } = await import('read-excel-file/node');
  try {
    return await readSheet(buf);
  } catch (err) {
    throw new ImportFileError(`엑셀(.xlsx) 파일을 읽지 못했습니다: ${(err as Error).message}`);
  }
}

function isZip(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

/** 예전 엑셀(.xls)이 쓰는 OLE 복합 문서 시그니처 */
function isOleCompoundFile(buf: Buffer): boolean {
  const sig = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return buf.length >= sig.length && sig.every((b, i) => buf[i] === b);
}

function isBlank(cell: Cell | null | undefined): boolean {
  return cell === null || cell === undefined || cell === '';
}

/**
 * 첫 행을 헤더로 써서 객체 배열로 바꾼다. 내용이 모두 빈 행은 건너뛴다.
 * `row`는 파일에서의 실제 행 번호(헤더 = 1행).
 */
function gridToRows(grid: Grid): { headers: string[]; rows: { row: number; raw: RawRow }[] } {
  const [headerRow, ...body] = grid;
  if (!headerRow) return { headers: [], rows: [] };

  const headers: string[] = [];
  const colIndex = new Map<string, number>();
  headerRow.forEach((cell, i) => {
    if (isBlank(cell)) return;
    const name = String(cell).trim();
    if (colIndex.has(name)) return; // 같은 이름이 여러 번 나오면 첫 번째 열을 쓴다.
    colIndex.set(name, i);
    headers.push(name);
  });

  const rows: { row: number; raw: RawRow }[] = [];
  body.forEach((cells, idx) => {
    if (cells.every(isBlank)) return;
    const raw: RawRow = {};
    for (const [name, i] of colIndex) {
      const v = cells[i];
      raw[name] = v === null || v === undefined ? '' : v;
    }
    rows.push({ row: idx + 2, raw });
  });
  return { headers, rows };
}

// ── 메인 파서 ─────────────────────────────────────────────────

export async function parseSubscriptionFile(buf: Buffer, ext: string): Promise<ImportResult> {
  const lowerExt = ext.toLowerCase();
  if (lowerExt === 'xls' || isOleCompoundFile(buf)) {
    throw new ImportFileError(XLS_NOT_SUPPORTED_MESSAGE);
  }

  const grid = lowerExt === 'xlsx' || isZip(buf) ? await readXlsxGrid(buf) : readCsvGrid(buf);
  const { headers, rows } = gridToRows(grid);

  if (rows.length === 0) return { rows: [], errors: [] };

  const colMap: Partial<Record<keyof ImportRow, string>> = {};
  for (const field of Object.keys(FIELD_ALIASES) as (keyof ImportRow)[]) {
    const found = findCol(headers, field);
    if (found) colMap[field] = found;
  }

  const result: ImportResult = { rows: [], errors: [] };

  for (const { row: rowNum, raw } of rows) {
    const nameRaw = String(raw[colMap.serviceName ?? ''] ?? '').trim();
    if (!nameRaw) {
      result.errors.push({ row: rowNum, message: '서비스명이 비어 있습니다.' });
      continue;
    }

    const amountRaw = raw[colMap.currentAmount ?? ''];
    const amount = parseAmount(amountRaw);
    if (amount === null || amount < 0) {
      result.errors.push({ row: rowNum, message: `금액 파싱 실패: "${String(amountRaw)}"` });
      continue;
    }

    const dayRaw = raw[colMap.billingDay ?? ''];
    const dayRead = colMap.billingDay ? parseDay(dayRaw) : undefined;
    if (dayRead === null) {
      result.errors.push({ row: rowNum, message: `결제일 파싱 실패: "${String(dayRaw)}"` });
      continue;
    }

    const currencyRaw = String(raw[colMap.currency ?? ''] ?? '').trim();
    const currency = currencyRaw ? lookup(CURRENCY_ALIASES, currencyRaw) : (currencyInAmount(amountRaw) ?? 'KRW');
    if (currency === null) {
      result.errors.push({ row: rowNum, message: `통화를 알 수 없음: "${currencyRaw}" — KRW, USD, EUR, JPY, GBP 중 하나로 적어 주세요` });
      continue;
    }

    const cycleRaw = String(raw[colMap.billingCycle ?? ''] ?? '').trim();
    const cycle = cycleRaw ? lookup(CYCLE_ALIASES, cycleRaw) : 'monthly';
    if (cycle === null) {
      result.errors.push({ row: rowNum, message: `결제 주기를 알 수 없음: "${cycleRaw}" — 월간(monthly)이나 연간(yearly)만 읽습니다` });
      continue;
    }

    const startedRaw = colMap.startedAt ? raw[colMap.startedAt] : undefined;
    const startedError = startDateError(startedRaw);
    if (startedError) {
      result.errors.push({ row: rowNum, message: startedError });
      continue;
    }
    const startedAt = parseDate(startedRaw);
    // 결제일 열이 없으면 시작일의 날 (시작일도 없으면 1일)
    const day = dayRead ?? (startedAt ? Number(startedAt.slice(8, 10)) : 1);

    const category = colMap.category
      ? String(raw[colMap.category] ?? '').trim() || undefined
      : undefined;

    const rawUrl = colMap.url ? String(raw[colMap.url] ?? '').trim() : '';
    const url = rawUrl.match(/^https?:\/\//) ? rawUrl : undefined;

    result.rows.push({
      serviceName: nameRaw,
      currentAmount: amount,
      currency,
      billingCycle: cycle,
      billingDay: day,
      startedAt,
      category,
      url,
    });
  }

  return result;
}
