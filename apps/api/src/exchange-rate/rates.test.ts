import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { FrankfurterResponse } from './frankfurter';
import { ExchangeRateService, roundMoney, type RateFetcher } from './rates';

// ── 환율 환산 (단계 14) — 외부 요청 없이 가짜 Frankfurter 로 ──

let dir: string;
let db: DbProvider;

beforeAll(async () => {
  const { FileMigrationRunner, SqliteProvider } = await import('@fieldstack/core');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-rates-'));
  db = new SqliteProvider({ connectionString: path.join(dir, 'test.db') });
  await db.connect();
  await new FileMigrationRunner(db, 'core', path.join(__dirname, '..', 'migrations', 'core')).run();
});

afterAll(async () => {
  await db.disconnect();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 주말·휴일은 직전 영업일 환율을 주는 가짜 Frankfurter */
function fake(calls: string[], opts: { offline?: boolean } = {}): RateFetcher {
  const businessDay = (d: string): string => {
    let t = new Date(`${d}T00:00:00Z`);
    while (t.getUTCDay() === 0 || t.getUTCDay() === 6) t = new Date(t.getTime() - 86_400_000);
    return t.toISOString().slice(0, 10);
  };
  const res = (date: string, base: string, target: string, rate: number): FrankfurterResponse => ({ amount: 1, base, date, rates: { [target]: rate } });
  return {
    forDate: async (date, base, target) => {
      calls.push(date);
      if (opts.offline) throw new Error('offline');
      const d = businessDay(date);
      return res(d, base, target, 1400 + Number(d.slice(8, 10)));
    },
    latest: async (base, target) => {
      calls.push('latest');
      if (opts.offline) throw new Error('offline');
      return res('2026-12-23', base, target, 1450);
    },
  };
}

const NOW = () => new Date('2026-12-24T03:00:00Z');

describe('환율 환산', () => {
  it('같은 통화는 1, 반올림 자리 (KRW 0자리 · USD 2자리)', async () => {
    const svc = new ExchangeRateService(db, undefined, fake([]), NOW);
    expect(await svc.quote('KRW', 'krw', '2026-12-01')).toMatchObject({ rate: 1, source: 'same' });
    expect(roundMoney(1234.5, 'KRW')).toBe(1235);
    expect(roundMoney(1.005 * 100, 'USD')).toBe(100.5);
  });

  it('과거 날짜는 그날 환율을 한 번만 받고, 주말은 저장된 금요일 환율을 다시 씀', async () => {
    const calls: string[] = [];
    const svc = new ExchangeRateService(db, undefined, fake(calls), NOW);
    const fri = await svc.convert(10, 'USD', 'KRW', '2026-12-18');
    expect(fri).toMatchObject({ amount: 14180, currency: 'KRW', quote: { rate: 1418, rateDate: '2026-12-18' } });
    expect(await svc.quote('USD', 'KRW', '2026-12-18')).toMatchObject({ rate: 1418 });
    const sat = await svc.quote('USD', 'KRW', '2026-12-19');
    const sun = await svc.quote('USD', 'KRW', '2026-12-20');
    expect([sat.rateDate, sun.rateDate]).toEqual(['2026-12-18', '2026-12-18']);
    expect(calls).toEqual(['2026-12-18']); // 주말 두 날은 외부 요청 없음
    expect((await svc.quote('USD', 'KRW', '2026-12-21')).rate).toBe(1421); // 월요일은 새로
    expect(calls).toEqual(['2026-12-18', '2026-12-21']);
  });

  it('오늘·미래는 최신 환율 (6시간 동안 다시 안 물음)', async () => {
    const calls: string[] = [];
    const svc = new ExchangeRateService(db, undefined, fake(calls), NOW);
    expect(await svc.quote('USD', 'KRW', '2027-01-05')).toMatchObject({ rate: 1450, rateDate: '2026-12-23' });
    await svc.quote('USD', 'KRW');
    expect(calls).toEqual(['latest']);
  });

  it('연결이 안 되면 4일 안 저장값, 없으면 오류 (부르는 쪽이 "환산 못 함"으로 표시)', async () => {
    const svc = new ExchangeRateService(db, undefined, fake([], { offline: true }), NOW);
    expect(await svc.quote('USD', 'KRW', '2026-12-22')).toMatchObject({ rate: 1421, rateDate: '2026-12-21' });
    await expect(svc.quote('USD', 'KRW', '2026-11-03')).rejects.toThrow('offline');
    expect(await svc.quote('USD', 'KRW')).toMatchObject({ rate: 1450 }); // 최신은 14일 안 저장값
    await expect(svc.quote('EUR', 'JPY')).rejects.toThrow('offline');
  });
});
