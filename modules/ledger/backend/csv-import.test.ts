import { describe, expect, it } from 'vitest';

import { detectFormat, importKeys, parseCsv, parseImportRows } from './csv-import.js';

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
