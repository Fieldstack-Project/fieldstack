import { describe, expect, it } from 'vitest';

import { dateError, detectFormat, importKeys, parseCsv, parseDate, parseImportRows } from './csv-import.js';
import type { ImportMapping } from '../types/index.js';

// ── CSV 가져오기 (단계 14 점검) ──

describe('CSV 가져오기', () => {
  it('KB국민은행처럼 입금·출금 열이 따로면 두 열을 다 읽음 (예전에는 출금 줄이 모두 "금액 파싱 실패")', () => {
    const text = [
      '거래일자,거래시간,입금금액,출금금액,거래내용,잔액',
      '2026.12.01,09:00:00,,13900,넷플릭스,986100',
      '2026.12.02,10:00:00,"1,000,000",,급여,1986100',
    ].join('\n');
    const [headers, ...rows] = parseCsv(text);
    const mapping = detectFormat(headers!);
    expect(mapping).toMatchObject({ dateCol: '거래일자', amountCol: '입금금액', outAmountCol: '출금금액' });
    const parsed = parseImportRows(rows, headers!, mapping, 'KRW');
    expect(parsed.map((r) => r.parseError)).toEqual([undefined, undefined]);
    expect(parsed.map((r) => [r.mapped.date, r.mapped.type, r.mapped.amount])).toEqual([
      ['2026-12-01', 'expense', 13900],
      ['2026-12-02', 'income', 1000000],
    ]);
  });

  it('지문: 같은 줄을 다시 가져오면 같은 지문, 완전히 같은 줄 두 개는 서로 다른 지문', () => {
    const rows = [
      ['2026-12-01', '-4500', '커피'],
      ['2026-12-01', '-4500', '커피'],
      ['2026-12-01', '-4500', '커피 '], // 앞뒤 공백만 다르면 같은 내용
    ];
    const a = importKeys(rows);
    expect(a[0]).not.toBe(a[1]);
    expect(a[2]).not.toBe(a[0]); // 세 번째 "같은 줄"
    expect(new Set(a).size).toBe(3);
    expect(importKeys(rows)).toEqual(a); // 다시 읽어도 같음
    expect(importKeys([rows[0]!])[0]).toBe(a[0]); // 첫 줄만 든 파일도 같은 지문 → 이미 가져온 것으로 앎
  });

  it('금액 0 은 파싱 오류', () => {
    const parsed = parseImportRows([['2026-12-01', '0', 'x']], ['날짜', '금액', '내용'], { dateCol: '날짜', amountCol: '금액', descriptionCol: '내용', amountSignDeterminesType: true }, 'KRW');
    expect(parsed[0]!.parseError).toContain('금액');
  });
});

describe('CSV 수입·지출 판정', () => {
  const headers = ['날짜', '금액', '내용', '구분'];
  const rows = [['2026-12-01', '5000', 'a', '출금'], ['2026-12-02', '7000', 'b', '입금']];
  const types = (over: Partial<ImportMapping>) =>
    parseImportRows(rows, headers, { ...detectFormat(headers), ...over }, 'KRW').map((r) => r.mapped.type);

  it('열 맞추기에서 고른 유형·구분 열이 금액 부호보다 먼저다', () => {
    expect(detectFormat(headers).amountSignDeterminesType).toBe(true);
    expect(types({})).toEqual(['income', 'income']); // 고르기 전: 부호로 판정
    expect(types({ typeCol: '구분' })).toEqual(['expense', 'income']);
    expect(types({ fixedType: 'expense' })).toEqual(['expense', 'expense']);
  });
});

// ── 날짜 범위·형식 (5부 F4) ──

describe('CSV 날짜 읽기', () => {
  it.each([
    ['2026-04-19', '2026-04-19'],
    ['2026.04.19', '2026-04-19'],
    ['2026/04/19', '2026-04-19'],
    ['2026/4/9', '2026-04-09'],
    ['2026. 04. 19.', '2026-04-19'],
    ['20260419', '2026-04-19'],
    ['2026.04.19 13:21:00', '2026-04-19'],
    ['2026-04-19T13:21:00+09:00', '2026-04-19'],
    ['20260419 132100', '2026-04-19'],
    ['2028-02-29', '2028-02-29'],
    [' 2026-12-31 ', '2026-12-31'],
  ])('%s → %s', (raw, want) => {
    expect(parseDate(raw)).toBe(want);
    expect(dateError(raw)).toBeNull();
  });

  it.each([
    ['2026-13-01', '달은 1~12'],
    ['2026-00-10', '달은 1~12'],
    ['2026-04-31', '2026년 4월은 1~30일'],
    ['2026-02-29', '2026년 2월은 1~28일'],
    ['2026-01-00', '1~31일'],
    ['20261301', '달은 1~12'],
    ['04/19/2026', '연도가 앞에 오는 날짜'],
    ['4/9/2026', '연도가 앞에 오는 날짜'],
    ['19.04.2026', '연도가 앞에 오는 날짜'],
    ['04-19-2026 10:00', '연도가 앞에 오는 날짜'],
    ['2026-4', '날짜 파싱 실패'],
    ['어제', '날짜 파싱 실패'],
    ['', '비어 있습니다'],
  ])('%s → 오류 (%s)', (raw, why) => {
    expect(parseDate(raw)).toBeNull();
    expect(dateError(raw)).toContain(why);
  });

  it('미국식 날짜는 미리보기에서 오류로 잡고 날짜를 넣지 않는다 (예전에는 "0419-20-26"으로 읽혔음)', () => {
    const text = ['Date,Amount,Description', '04/19/2026,-12.50,Coffee', '2026-04-20,-3.00,Tea', '2026-02-30,-1.00,Bad'].join('\n');
    const [headers, ...rows] = parseCsv(text);
    const parsed = parseImportRows(rows, headers!, { dateCol: 'Date', amountCol: 'Amount', descriptionCol: 'Description', amountSignDeterminesType: true }, 'USD');
    expect(parsed[0]?.mapped.date).toBeUndefined();
    expect(parsed[0]?.parseError).toContain('04/19/2026');
    expect(parsed[0]?.parseError).toContain('연도가 앞에 오는 날짜');
    expect(parsed[1]?.mapped.date).toBe('2026-04-20');
    expect(parsed[1]?.parseError).toBeUndefined();
    expect(parsed[2]?.parseError).toContain('2026년 2월은 1~28일');
  });
});
