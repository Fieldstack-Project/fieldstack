/**
 * 구독 가져오기 파서 테스트 (apps/api의 vitest가 실행한다).
 *
 * __fixtures__ 파일:
 *   - subscriptions-ko.csv    UTF-8(BOM), 한국어 헤더, 오류 행 포함
 *   - subscriptions-euckr.csv EUC-KR, 한국어 별칭 헤더(서비스/가격/시작일)
 *   - subscriptions-en.xlsx   영어 헤더, 숫자 셀, 엑셀 날짜 셀(기본 서식 14 / 사용자 지정 서식), 두 번째 시트
 *   - legacy.xls              예전 엑셀 형식(BIFF8) — 지원하지 않음
 *
 * 예전 구현(SheetJS `xlsx` 0.18.5)과 같은 결과를 기대하되, 예전 구현의 버그였던 곳은 바로잡은 값을 기대한다:
 *   - CSV의 날짜(2024-01-15, 2023/03/01 등)가 "4530-63-75" 같은 값으로 깨지던 것 → 제대로 된 날짜
 *   - 엑셀 날짜 서식 셀의 시작일이 빠지던 것 → 날짜로 읽음
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  ImportFileError,
  XLS_NOT_SUPPORTED_MESSAGE,
  parseSubscriptionFile,
} from './file-import.js';
import { createSubscriptionSchema } from './validation.js';

const FIXTURES = fileURLToPath(new URL('./__fixtures__/', import.meta.url));
const fixture = (name: string): Buffer => fs.readFileSync(FIXTURES + name);
const csv = (text: string): Buffer => Buffer.from(text, 'utf-8');

describe('parseSubscriptionFile — 고정 파일', () => {
  it('UTF-8 CSV: 한국어 헤더 매핑, 금액·결제일·날짜 해석, 오류 행 번호', async () => {
    const result = await parseSubscriptionFile(fixture('subscriptions-ko.csv'), 'csv');

    expect(result.rows).toEqual([
      {
        serviceName: 'Netflix',
        currentAmount: 17000,
        currency: 'KRW',
        billingCycle: 'monthly',
        billingDay: 15,
        startedAt: '2024-01-15',
        category: '영상',
        url: 'https://www.netflix.com',
      },
      {
        serviceName: 'Spotify',
        currentAmount: 10.99,
        currency: 'USD',
        billingCycle: 'yearly',
        billingDay: 1,
        startedAt: '2023-03-01',
        category: '음악',
        // "spotify.com"은 http(s)로 시작하지 않아 버린다
      },
      {
        serviceName: 'iCloud',
        currentAmount: 4400,
        currency: 'KRW', // 빈 통화 → KRW
        billingCycle: 'yearly', // 연간
        billingDay: 28,
        startedAt: '2024-05-01', // 20240501
      },
    ]);
    expect(result.errors).toEqual([
      { row: 5, message: '서비스명이 비어 있습니다.' },
      { row: 6, message: '금액 파싱 실패: "abc"' },
      { row: 7, message: '결제일 파싱 실패: "32"' },
      { row: 8, message: '결제일 파싱 실패: ""' },
    ]);
  });

  it('EUC-KR CSV: 인코딩 자동 감지, 별칭 헤더, 결제주기·통화 열이 없으면 기본값', async () => {
    const result = await parseSubscriptionFile(fixture('subscriptions-euckr.csv'), 'csv');

    expect(result.rows).toEqual([
      {
        serviceName: '웨이브',
        currentAmount: 13900,
        currency: 'KRW',
        billingCycle: 'monthly',
        billingDay: 20,
        startedAt: '2022-12-01',
      },
      {
        serviceName: '티빙',
        currentAmount: 9500,
        currency: 'KRW',
        billingCycle: 'monthly',
        billingDay: 3,
      },
    ]);
    expect(result.errors).toEqual([]);
  });

  it('XLSX: 첫 번째 시트만, 숫자·문자열·엑셀 날짜 셀 해석', async () => {
    const result = await parseSubscriptionFile(fixture('subscriptions-en.xlsx'), 'xlsx');

    expect(result.rows).toEqual([
      {
        serviceName: 'YouTube Premium',
        currentAmount: 14900,
        currency: 'KRW',
        billingCycle: 'monthly',
        billingDay: 7,
        startedAt: '2024-03-10', // 문자열 셀
        category: 'Video',
        url: 'https://youtube.com',
      },
      {
        serviceName: 'ChatGPT',
        currentAmount: 20,
        currency: 'USD',
        billingCycle: 'monthly', // "Monthly"
        billingDay: 12, // 문자열 "12"
        startedAt: '2024-06-01', // 날짜 셀(기본 서식)
      },
      {
        serviceName: 'Adobe',
        currentAmount: 1234.5, // 문자열 "1,234.5"
        currency: 'EUR', // "eur"
        billingCycle: 'yearly',
        billingDay: 31,
        startedAt: '2023-12-25', // 숫자 20231225
        category: 'Design',
        // ftp:// 주소는 버린다
      },
      {
        serviceName: 'Notion',
        currentAmount: 8,
        currency: 'USD',
        billingCycle: 'monthly',
        billingDay: 20,
        startedAt: '2024-01-01', // 날짜 셀(사용자 지정 서식 yyyy"년" m"월" d"일")
        category: 'Tools',
        url: 'https://notion.so',
      },
    ]);
    expect(result.errors).toEqual([
      { row: 5, message: '서비스명이 비어 있습니다.' },
      { row: 6, message: '결제일 파싱 실패: "0"' },
    ]);
  });

  it('XLS(예전 형식): 지원하지 않는다는 안내와 함께 ImportFileError', async () => {
    const buf = fixture('legacy.xls');
    await expect(parseSubscriptionFile(buf, 'xls')).rejects.toThrow(ImportFileError);
    await expect(parseSubscriptionFile(buf, 'xls')).rejects.toThrow(XLS_NOT_SUPPORTED_MESSAGE);
    // 확장자만 .xlsx로 바꾼 예전 파일도 내용으로 알아본다
    await expect(parseSubscriptionFile(buf, 'xlsx')).rejects.toThrow(XLS_NOT_SUPPORTED_MESSAGE);
  });

  it('미리보기에서 나온 행은 가져오기(commit) 검증을 모두 통과한다', async () => {
    for (const [name, ext] of [
      ['subscriptions-ko.csv', 'csv'],
      ['subscriptions-euckr.csv', 'csv'],
      ['subscriptions-en.xlsx', 'xlsx'],
    ] as const) {
      const { rows } = await parseSubscriptionFile(fixture(name), ext);
      for (const row of rows) {
        expect(createSubscriptionSchema.safeParse(row).success, `${name}: ${row.serviceName}`).toBe(
          true,
        );
      }
    }
  });
});

describe('parseSubscriptionFile — CSV 세부 동작', () => {
  it('구분자 자동 감지: 탭, 세미콜론', async () => {
    const expected = [
      {
        serviceName: 'A',
        currentAmount: 1000,
        currency: 'KRW',
        billingCycle: 'monthly',
        billingDay: 3,
      },
    ];
    const tsv = await parseSubscriptionFile(csv('서비스명\t금액\t결제일\nA\t"1,000"\t3\n'), 'csv');
    const semi = await parseSubscriptionFile(csv('서비스명;금액;결제일\nA;1000;3\n'), 'csv');
    expect(tsv).toEqual({ rows: expected, errors: [] });
    expect(semi).toEqual({ rows: expected, errors: [] });
  });

  it('금액: 쉼표, 앞의 통화 기호, 뒤의 단위 글자', async () => {
    const result = await parseSubscriptionFile(
      csv('서비스명,금액,결제일\nA,"$10.99",1\nB,"₩17,000",1\nC,"17,000원",1\nD,-5,1\n'),
      'csv',
    );
    expect(result.rows.map((r) => r.currentAmount)).toEqual([10.99, 17000, 17000]);
    expect(result.errors).toEqual([{ row: 5, message: '금액 파싱 실패: "-5"' }]);
  });

  it('날짜: 하이픈·슬래시·점·숫자 8자리·시간 포함, 비어 있으면 비움', async () => {
    const dates = [
      '2024-01-15',
      '2024/01/15',
      '2024.01.15',
      '20240115',
      '2024-01-15 10:00',
      '2024/1/5',
      '2024. 01. 15.',
      '',
    ];
    const text = ['서비스명,금액,결제일,시작일', ...dates.map((d) => `X,1,1,${d}`)].join('\n');
    const result = await parseSubscriptionFile(csv(text), 'csv');
    expect(result.errors).toEqual([]);
    expect(result.rows.map((r) => r.startedAt)).toEqual([
      '2024-01-15',
      '2024-01-15',
      '2024-01-15',
      '2024-01-15',
      '2024-01-15',
      '2024-01-05',
      '2024-01-15',
      undefined,
    ]);
  });

  it('날짜: 미국식·일.월.연도·없는 날짜·읽을 수 없는 값은 조용히 넣지 않고 행 오류 (가계부와 같은 기준)', async () => {
    const dates = [
      '04/19/2026', // 미국식 — 예전에는 "0419-20-26"으로 읽었음
      '04192026', // 숫자만 써도 연도가 앞이 아니면 오류
      '19.04.2026', // 일.월.연도
      '2026-13-01', // 13월
      '2026-02-29', // 2026년은 평년
      '2026-04-31', // 4월은 30일까지
      '2026-00-10', // 0월
      'Jan 15 2024',
      'abc',
      '2028-02-29', // 윤년 — 통과
    ];
    const text = ['서비스명,금액,결제일,시작일', ...dates.map((d, i) => `S${i},1,1,${d}`)].join('\n');
    const result = await parseSubscriptionFile(csv(text), 'csv');
    expect(result.rows.map((r) => [r.serviceName, r.startedAt])).toEqual([['S9', '2028-02-29']]);
    expect(result.errors.map((e) => e.row)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const [us, compact, dmy, m13, feb29, apr31, m0, eng, abc] = result.errors.map((e) => e.message);
    expect(us).toContain('연도가 앞에 오는 날짜');
    expect(us).toContain('"04/19/2026"');
    expect(dmy).toContain('연도가 앞에 오는 날짜');
    expect(compact).toContain('시작일 범위 오류'); // 0419-20-26 → 20월
    expect(m13).toContain('달은 1~12');
    expect(feb29).toContain('2026년 2월은 1~28일');
    expect(apr31).toContain('2026년 4월은 1~30일');
    expect(m0).toContain('달은 1~12');
    expect(eng).toContain('시작일 파싱 실패');
    expect(abc).toContain('시작일 파싱 실패');
  });

  it('빈 줄은 건너뛰고, 오류 행 번호는 파일의 실제 행 번호', async () => {
    const result = await parseSubscriptionFile(
      csv('서비스명,금액,결제일\nA,1,3\n,,\n\nB,x,3\n'),
      'csv',
    );
    expect(result.rows.map((r) => r.serviceName)).toEqual(['A']);
    expect(result.errors).toEqual([{ row: 5, message: '금액 파싱 실패: "x"' }]);
  });

  it('따옴표 안 줄바꿈, 앞뒤 공백, 결제일 열이 없으면 1일', async () => {
    const result = await parseSubscriptionFile(csv('서비스명,금액\n"A\nB", 5 \n  C  ,7\n'), 'csv');
    expect(result.rows).toEqual([
      { serviceName: 'A\nB', currentAmount: 5, currency: 'KRW', billingCycle: 'monthly', billingDay: 1 },
      { serviceName: 'C', currentAmount: 7, currency: 'KRW', billingCycle: 'monthly', billingDay: 1 },
    ]);
  });

  it('결제일 열이 없으면 시작일의 날, 시작일도 비어 있으면 1일', async () => {
    const r = await parseSubscriptionFile(csv('서비스명,금액,시작일,주기\nA,1,2026-03-10,연간\nB,1,2026-01-31,월간\nC,1,,월간\n'), 'csv');
    expect(r.rows.map((x) => [x.serviceName, x.billingDay])).toEqual([['A', 10], ['B', 31], ['C', 1]]);
    // 결제일 열이 있으면 그 값이 먼저, 비어 있으면 그대로 오류
    const both = await parseSubscriptionFile(csv('서비스명,금액,결제일,시작일\nA,1,5,2026-03-10\nB,1,,2026-03-10\n'), 'csv');
    expect([both.rows.map((x) => x.billingDay), both.errors.length]).toEqual([[5], 1]);
  });

  it('통화·결제 주기를 여러 표기로 읽고, 모르는 값은 원화·월 결제로 넣지 않고 오류로 알린다', async () => {
    const result = await parseSubscriptionFile(
      csv('서비스명,금액,통화,결제주기\nA,1,$,매년\nB,1,원,1년\nC,1,유로,매월\nD,1,,\nE,1,CAD,월간\nF,1,USD,주간\n'),
      'csv',
    );
    expect(result.rows.map((r) => [r.serviceName, r.currency, r.billingCycle])).toEqual([
      ['A', 'USD', 'yearly'], ['B', 'KRW', 'yearly'], ['C', 'EUR', 'monthly'], ['D', 'KRW', 'monthly'],
    ]);
    expect(result.errors.map((e) => e.row)).toEqual([6, 7]);
    expect(result.errors[0]!.message).toContain('"CAD"');
    expect(result.errors[1]!.message).toContain('"주간"');
  });

  it('통화 칸이 없으면 금액에 적힌 기호를 통화로 읽는다', async () => {
    const result = await parseSubscriptionFile(csv('서비스명,금액\nA,"$10.99"\nB,"17,000원"\nC,9 EUR\nD,5\n'), 'csv');
    expect(result.rows.map((r) => [r.currentAmount, r.currency])).toEqual([[10.99, 'USD'], [17000, 'KRW'], [9, 'EUR'], [5, 'KRW']]);
  });

  it('헤더만 있거나 빈 파일이면 결과도 비어 있음', async () => {
    expect(await parseSubscriptionFile(csv('서비스명,금액,결제일\n'), 'csv')).toEqual({
      rows: [],
      errors: [],
    });
    expect(await parseSubscriptionFile(csv(''), 'csv')).toEqual({ rows: [], errors: [] });
  });

  it('깨진 XLSX는 ImportFileError', async () => {
    const notReallyXlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)]);
    await expect(parseSubscriptionFile(notReallyXlsx, 'xlsx')).rejects.toThrow(ImportFileError);
  });
});
