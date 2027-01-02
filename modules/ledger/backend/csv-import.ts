/**
 * CSV 가져오기 — 파서, 인코딩 감지, 포맷 자동 감지, 중복 판정
 *
 * 외부 패키지 없이 Node.js 기본 API만 사용.
 * - UTF-8 BOM 처리
 * - EUC-KR → UTF-8 변환 (TextDecoder)
 * - 국내 주요 은행·카드사 CSV 포맷 자동 감지
 */

import { createHash } from 'node:crypto';

import { CURRENCIES } from './validation.js';
import type { EntryType, ImportMapping, ImportPreviewRow } from '../types/index.js';

// ── CSV 기본 파서 ─────────────────────────────────────────────

/**
 * RFC 4180 준수 CSV 파서 (따옴표 내 쉼표·줄바꿈 처리)
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
        i++;
      } else if (ch === ',') {
        row.push(field.trim());
        field = '';
        i++;
      } else if (ch === '\r') {
        // CRLF or CR
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
        if (text[i + 1] === '\n') i++;
        i++;
      } else if (ch === '\n') {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
        i++;
      } else {
        field += ch;
        i++;
      }
    }
  }

  // 마지막 행
  if (field || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }

  // 빈 마지막 행 제거
  if (rows.length > 0) {
    const last = rows[rows.length - 1]!;
    if (last.length === 1 && last[0] === '') rows.pop();
  }

  return rows;
}

// ── 인코딩 감지 및 디코딩 ──────────────────────────────────────

/**
 * Buffer를 문자열로 변환 (UTF-8 BOM / EUC-KR 자동 감지)
 */
export function decodeBuffer(buf: Buffer): string {
  // UTF-8 BOM (EF BB BF)
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf-8');
  }

  // UTF-8 유효성 검사
  const asUtf8 = buf.toString('utf-8');
  if (!asUtf8.includes('\uFFFD')) {
    return asUtf8;
  }

  // EUC-KR 시도
  try {
    const decoder = new TextDecoder('euc-kr', { fatal: true });
    return decoder.decode(buf);
  } catch {
    // fallback
    return asUtf8;
  }
}

// ── 포맷 자동 감지 ─────────────────────────────────────────────

interface FormatDetection {
  mapping: ImportMapping;
  confidence: number;
}

/**
 * 헤더 행을 분석해 국내 은행/카드사 포맷을 자동 감지.
 * confidence 0~1 (1 = 완벽 일치)
 */
export function detectFormat(headers: string[]): ImportMapping {
  const hs = headers.map((h) => h.trim());

  const detections: FormatDetection[] = [
    detectOwnExport(hs), // 이름이 겹치는 은행 형식보다 먼저 (같은 점수면 앞의 것)
    detectKbBank(hs),
    detectShinhanBank(hs),
    detectHanaBank(hs),
    detectWooriBank(hs),
    detectShinhanCard(hs),
    detectKbCard(hs),
    detectGeneric(hs),
  ];

  detections.sort((a, b) => b.confidence - a.confidence);
  return detections[0]!.mapping;
}

function col(headers: string[], candidates: string[]): string | undefined {
  for (const c of candidates) {
    const found = headers.find((h) => h.includes(c));
    if (found) return found;
  }
  return undefined;
}

/** 이 앱에서 내보낸 CSV (service.ts exportEntriesCsv): 금액은 늘 양수이고 수입·지출은 유형 열에 있다 */
function detectOwnExport(hs: string[]): FormatDetection {
  const own = ['날짜', '유형', '금액', '통화', '카테고리', '내용', '결제수단', '메모'].every((h) => hs.includes(h));
  if (!own) return { mapping: detectGeneric(hs).mapping, confidence: 0 };
  return {
    mapping: {
      dateCol: '날짜',
      amountCol: '금액',
      typeCol: '유형',
      currencyCol: '통화',
      categoryCol: '카테고리',
      descriptionCol: '내용',
      paymentMethodCol: '결제수단',
      notesCol: '메모',
      tagsCol: hs.includes('태그') ? '태그' : undefined,
    },
    confidence: 1,
  };
}

function detectKbBank(hs: string[]): FormatDetection {
  // KB국민은행: 거래일자, 거래시간, 입금금액, 출금금액, 거래내용, 잔액
  const dateCol = col(hs, ['거래일자', '날짜']);
  const inCol = col(hs, ['입금금액', '입금']);
  const outCol = col(hs, ['출금금액', '출금']);
  const descCol = col(hs, ['거래내용', '적요', '내용']);
  const score = [dateCol, inCol, outCol, descCol].filter(Boolean).length;
  if (!dateCol || (!inCol && !outCol)) return { mapping: detectGeneric(hs).mapping, confidence: 0 };
  const mapping: ImportMapping = {
    dateCol: dateCol,
    amountCol: inCol ?? outCol ?? '',
    amountSignDeterminesType: false,
    descriptionCol: descCol,
  };
  if (inCol && outCol) {
    // 입금·출금 열이 따로 — 출금 열에 값이 있으면 지출, 아니면 입금 열로 수입
    // (단계 14 전에는 입금 열만 읽어서 출금 줄이 모두 "금액 파싱 실패"였음)
    mapping.amountCol = inCol;
    mapping.outAmountCol = outCol;
  } else if (outCol && !inCol) {
    mapping.fixedType = 'expense';
  } else if (inCol && !outCol) {
    mapping.fixedType = 'income';
  }
  return { mapping, confidence: score / 4 };
}

function detectShinhanBank(hs: string[]): FormatDetection {
  const dateCol = col(hs, ['거래일', '거래일자']);
  const amtCol = col(hs, ['거래금액', '금액']);
  const typeCol = col(hs, ['입출구분', '거래구분', '구분']);
  const descCol = col(hs, ['적요', '거래내용', '내용']);
  const score = [dateCol, amtCol, typeCol, descCol].filter(Boolean).length;
  if (!dateCol || !amtCol) return { mapping: detectGeneric(hs).mapping, confidence: 0 };
  const mapping: ImportMapping = {
    dateCol: dateCol!,
    amountCol: amtCol!,
    typeCol,
    incomeValues: ['입금', '수입', 'CR'],
    descriptionCol: descCol,
  };
  return { mapping, confidence: score / 4 };
}

function detectHanaBank(hs: string[]): FormatDetection {
  const dateCol = col(hs, ['거래일시', '날짜']);
  const amtCol = col(hs, ['거래금액', '금액']);
  const descCol = col(hs, ['적요', '내용']);
  const score = [dateCol, amtCol, descCol].filter(Boolean).length;
  if (!dateCol || !amtCol) return { mapping: detectGeneric(hs).mapping, confidence: 0 };
  const mapping: ImportMapping = {
    dateCol: dateCol!,
    amountCol: amtCol!,
    amountSignDeterminesType: true,
    descriptionCol: descCol,
  };
  return { mapping, confidence: score / 3 };
}

function detectWooriBank(hs: string[]): FormatDetection {
  const dateCol = col(hs, ['거래일', '일자']);
  const inCol = col(hs, ['입금액', '입금']);
  const outCol = col(hs, ['출금액', '출금']);
  const descCol = col(hs, ['거래내역', '적요', '내용']);
  const score = [dateCol, inCol || outCol, descCol].filter(Boolean).length;
  if (!dateCol) return { mapping: detectGeneric(hs).mapping, confidence: 0 };
  const mapping: ImportMapping = {
    dateCol: dateCol!,
    amountCol: inCol ?? outCol ?? '',
    descriptionCol: descCol,
  };
  if (inCol && outCol) mapping.outAmountCol = outCol;
  else if (outCol) mapping.fixedType = 'expense';
  return { mapping, confidence: score / 3 };
}

function detectShinhanCard(hs: string[]): FormatDetection {
  const dateCol = col(hs, ['이용일', '거래일', '승인일']);
  const amtCol = col(hs, ['이용금액', '승인금액', '금액']);
  const descCol = col(hs, ['가맹점명', '상호명', '이용처']);
  const score = [dateCol, amtCol, descCol].filter(Boolean).length;
  if (!dateCol || !amtCol) return { mapping: detectGeneric(hs).mapping, confidence: 0 };
  const mapping: ImportMapping = {
    dateCol: dateCol!,
    amountCol: amtCol!,
    fixedType: 'expense',
    descriptionCol: descCol,
  };
  return { mapping, confidence: score / 3 };
}

function detectKbCard(hs: string[]): FormatDetection {
  const dateCol = col(hs, ['이용일자', '승인일자', '거래일']);
  const amtCol = col(hs, ['이용금액', '국내이용금액', '금액']);
  const descCol = col(hs, ['가맹점', '상호', '이용처']);
  const score = [dateCol, amtCol, descCol].filter(Boolean).length;
  if (!dateCol || !amtCol) return { mapping: detectGeneric(hs).mapping, confidence: 0 };
  const mapping: ImportMapping = {
    dateCol: dateCol!,
    amountCol: amtCol!,
    fixedType: 'expense',
    descriptionCol: descCol,
  };
  return { mapping, confidence: score / 3 };
}

function detectGeneric(hs: string[]): FormatDetection {
  const dateCol =
    col(hs, ['date', '날짜', '일자', '거래일']) ?? hs[0] ?? '';
  const amtCol =
    col(hs, ['amount', '금액', '거래금액', '이용금액']) ??
    hs.find((h) => /금액|amount/i.test(h)) ??
    hs[1] ??
    '';
  const descCol = col(hs, ['description', '내용', '적요', '설명', '메모']);
  const mapping: ImportMapping = {
    dateCol,
    amountCol: amtCol,
    amountSignDeterminesType: true,
    descriptionCol: descCol,
  };
  return { mapping, confidence: 0.1 };
}

// ── 날짜 파싱 ─────────────────────────────────────────────────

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

/**
 * 날짜가 왜 안 읽히는지 (미리보기 오류 문구). 읽히면 null.
 * - 연도가 앞에 오지 않는 날짜(미국식 04/19/2026, 19.04.2026 등)는 달·일 순서를 알 수 없어 읽지 않는다
 *   — 조용히 틀린 날짜로 넣지 않게.
 * - 달은 1~12, 일은 1~그 달의 말일 (2026-02-30, 2026-13-01은 오류)
 */
export function dateError(raw: string): string | null {
  const t = raw.trim();
  if (!t) return '날짜가 비어 있습니다';
  if (/^\d{1,2}\s*[-./]\s*\d{1,2}\s*[-./]\s*\d{4}(?:$|[^\d])/.test(t)) {
    return `날짜 형식을 알 수 없음: "${t}" — 연도가 앞에 오는 날짜(예: 2026-04-19)만 읽습니다. 월/일/연도(04/19/2026)나 일.월.연도는 달·일 순서를 알 수 없어 읽지 않습니다`;
  }
  const d = readYearFirst(t);
  if (!d) return `날짜 파싱 실패: "${t}"`;
  if (d.month < 1 || d.month > 12) return `날짜 범위 오류: "${t}" — 달은 1~12여야 합니다`;
  const last = daysInMonth(d.year, d.month);
  if (d.day < 1 || d.day > last) return `날짜 범위 오류: "${t}" — ${d.year}년 ${d.month}월은 1~${last}일입니다`;
  return null;
}

/**
 * 다양한 날짜 형식 → YYYY-MM-DD (읽을 수 없거나 없는 날짜면 null — 이유는 dateError)
 * - 2026.04.19, 2026/04/19, 2026/4/9, 20260419, 2026-04-19
 * - 날짜+시간: 2026.04.19 13:21:00, 2026-04-19T13:21:00 → 날짜만
 * - 달 1~12, 일 1~그 달의 말일만 (2026-02-29 ✗, 2028-02-29 ✓)
 * - 연도가 앞에 오지 않는 날짜(04/19/2026 등)는 읽지 않는다
 */
export function parseDate(raw: string): string | null {
  if (dateError(raw) !== null) return null;
  const d = readYearFirst(raw)!;
  return `${String(d.year).padStart(4, '0')}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}

// ── 금액 파싱 ─────────────────────────────────────────────────

/**
 * "1,234,567" / "1234567" / "-500" → 숫자
 */
export function parseAmount(raw: string): number | null {
  const s = raw.trim().replace(/,/g, '');
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
}

// ── 수입/지출 판정 ─────────────────────────────────────────────

const INCOME_VALUES = ['입금', '수입', 'CR', 'income'];

/** 사용자가 고른 것(고정 → 구분 열)이 먼저, 둘 다 없을 때만 금액의 부호 */
export function determineType(
  mapping: ImportMapping,
  row: Record<string, string>,
  amount: number,
): EntryType {
  if (mapping.fixedType) return mapping.fixedType;
  if (mapping.typeCol) {
    const val = (row[mapping.typeCol] ?? '').trim().toLowerCase();
    return (mapping.incomeValues ?? INCOME_VALUES).some((v) => val.includes(v.toLowerCase())) ? 'income' : 'expense';
  }
  if (mapping.amountSignDeterminesType) {
    return amount >= 0 ? 'income' : 'expense';
  }
  return 'expense';
}

// ── 줄 읽기 + 지문 ────────────────────────────────────────────

/** 셀 정리 (앞뒤 공백, 여러 칸 공백 → 한 칸) */
function norm(v: string): string {
  return v.trim().replace(/\s+/g, ' ');
}

/**
 * 줄 지문: 줄 전체(모든 열)의 내용 + 같은 내용 줄의 순번.
 * - 같은 CSV 를 다시 넣으면 같은 지문 → 이미 가져온 줄로 건너뜀.
 * - 금액·날짜가 같아도 시각·잔액·적요 중 하나라도 다르면 다른 지문 → 별개 거래로 남음.
 * - 모든 열이 완전히 같은 줄이 여러 개면(같은 가게 같은 금액 두 번) 1번째·2번째로 나뉨.
 */
export function importKeys(dataRows: string[][]): string[] {
  const seen = new Map<string, number>();
  return dataRows.map((cols) => {
    const body = cols.map(norm).join('\u001f');
    const n = (seen.get(body) ?? 0) + 1;
    seen.set(body, n);
    return 'csv:' + createHash('sha256').update(`${body}\u001e${n}`).digest('hex').slice(0, 40);
  });
}

export type ParsedImportRow = Pick<ImportPreviewRow, 'rowIndex' | 'raw' | 'mapped' | 'parseError' | 'importKey'>;

/** 파싱된 CSV 줄 → 날짜·금액·유형·설명 (+ 지문) */
export function parseImportRows(
  dataRows: string[][],
  headers: string[],
  mapping: ImportMapping,
  currency: string,
): ParsedImportRow[] {
  const keys = importKeys(dataRows);
  return dataRows.map((cols, idx) => {
    const raw: Record<string, string> = {};
    headers.forEach((h, i) => {
      raw[h] = cols[i] ?? '';
    });

    const rowCurrency = mapping.currencyCol ? (raw[mapping.currencyCol] ?? '').trim().toUpperCase() : '';
    const mapped: ImportPreviewRow['mapped'] = {
      currency: (CURRENCIES as readonly string[]).includes(rowCurrency) ? rowCurrency : currency,
    };
    let parseError: string | undefined;

    // 날짜
    const rawDate = raw[mapping.dateCol] ?? '';
    const date = parseDate(rawDate);
    if (date) mapped.date = date;
    else parseError = dateError(rawDate) ?? `날짜 파싱 실패: "${rawDate}"`;

    // 금액 (입금·출금 두 열이면 값이 있는 쪽)
    if (mapping.outAmountCol) {
      const inAmt = parseAmount(raw[mapping.amountCol] ?? '');
      const outAmt = parseAmount(raw[mapping.outAmountCol] ?? '');
      if (outAmt !== null && outAmt !== 0) {
        mapped.amount = Math.abs(outAmt);
        mapped.type = 'expense';
      } else if (inAmt !== null && inAmt !== 0) {
        mapped.amount = Math.abs(inAmt);
        mapped.type = 'income';
      } else {
        parseError = parseError ?? `금액 파싱 실패: 입금 "${raw[mapping.amountCol] ?? ''}" / 출금 "${raw[mapping.outAmountCol] ?? ''}"`;
      }
      if (mapped.type && mapping.fixedType) mapped.type = mapping.fixedType;
    } else {
      const rawAmt = raw[mapping.amountCol] ?? '';
      const rawNum = parseAmount(rawAmt);
      if (rawNum !== null && rawNum !== 0) {
        mapped.amount = Math.abs(rawNum);
        mapped.type = determineType(mapping, raw, rawNum);
      } else {
        parseError = parseError ?? `금액 파싱 실패: "${rawAmt}"`;
      }
    }

    // 설명
    if (mapping.descriptionCol) mapped.description = raw[mapping.descriptionCol] ?? '';
    if (mapping.categoryCol) mapped.categoryName = raw[mapping.categoryCol] ?? '';
    if (mapping.paymentMethodCol) mapped.paymentMethodName = raw[mapping.paymentMethodCol] ?? '';
    if (mapping.notesCol) mapped.notes = raw[mapping.notesCol] || undefined;
    // 내보낼 때 | 로 이어 적는다 (service.ts exportEntriesCsv)
    const tags = mapping.tagsCol ? (raw[mapping.tagsCol] ?? '').split('|').map((x) => x.trim()).filter(Boolean) : [];
    if (tags.length > 0) mapped.tags = tags;

    return { rowIndex: idx, raw, mapped, parseError, importKey: keys[idx]! };
  });
}
