/**
 * 환율 환산 서비스 (단계 14) — 모듈이 services.exchangeRates 로 쓴다.
 *
 * - 날짜를 주면 그날의 ECB 기준 환율(Frankfurter), 날짜가 없거나 미래면 최신 환율.
 * - 받은 환율은 exchange_rates 표에 저장하고 다시 묻지 않는다. 과거 날짜의 ECB 환율은 바뀌지 않으므로
 *   같은 거래를 다시 환산해도 같은 값이 나온다 (환산값을 거래에 따로 저장하지 않는 이유).
 * - 주말·ECB 휴일은 Frankfurter가 직전 영업일 환율을 준다. 그 경우 저장된 직전 영업일 환율을 다시 써서
 *   같은 주말 날짜를 물을 때마다 외부 요청을 보내지 않는다 (예전 getRateForDate 는 매번 다시 물었음).
 * - 외부 요청은 연동 관리(요청 수·한도·멈춤)를 거친다. 연결이 안 되면 저장된 값만 쓰고, 그것도 없으면 오류
 *   → 부르는 쪽이 "환산 못 함"으로 따로 보여 준다 (다른 통화를 그냥 더하지 않음).
 */

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { IntegrationService } from '../integrations/service';
import { FRANKFURTER_INTEGRATION, fetchLatestRate, fetchRateForDate, type FrankfurterResponse } from './frankfurter';

export interface RateQuote {
  from: string;
  to: string;
  rate: number;
  /** 환율이 나온 날짜 (주말이면 직전 영업일) */
  rateDate: string;
  /** 'frankfurter' (ECB) · 'same' (같은 통화) */
  source: string;
  /** 요청한 날짜 (null = 최신) */
  requestedDate: string | null;
}

export interface Conversion {
  amount: number;
  currency: string;
  quote: RateQuote;
}

export interface RateFetcher {
  forDate(date: string, base: string, target: string): Promise<FrankfurterResponse>;
  latest(base: string, target: string): Promise<FrankfurterResponse>;
}

const DEFAULT_FETCHER: RateFetcher = { forDate: fetchRateForDate, latest: fetchLatestRate };

/** 소수 자리 — KRW·JPY 는 0자리, 나머지 2자리 */
export function currencyDigits(currency: string): number {
  return ['KRW', 'JPY'].includes(currency.toUpperCase()) ? 0 : 2;
}

export function roundMoney(amount: number, currency: string): number {
  const f = 10 ** currencyDigits(currency);
  return Math.round(amount * f) / f;
}

function ymd(v: unknown): string {
  if (v instanceof Date) {
    // pg 는 DATE 를 로컬 자정 Date 로 준다
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  return String(v).slice(0, 10);
}

function utcDay(s: string): number {
  const [y, m, d] = s.split('-').map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

function addDays(s: string, n: number): string {
  return new Date(utcDay(s) + n * 86_400_000).toISOString().slice(0, 10);
}

/** ECB(TARGET) 가 환율을 내지 않는 날: 주말과 날짜가 고정된 휴일 (부활절 휴일은 다시 물어서 확인) */
function isNoRateDay(s: string): boolean {
  const day = new Date(utcDay(s)).getUTCDay();
  if (day === 0 || day === 6) return true;
  const md = s.slice(5);
  return md === '01-01' || md === '05-01' || md === '12-25' || md === '12-26';
}

type Row = { rate_date: unknown; rate: string | number; source: string };

export class ExchangeRateService {
  /** 최신 환율 메모 (같은 통화 쌍은 6시간 동안 다시 묻지 않음) */
  private readonly latestMemo = new Map<string, { at: number; quote: RateQuote }>();

  constructor(
    private readonly db: DbProvider,
    private readonly integrations?: IntegrationService,
    private readonly fetcher: RateFetcher = DEFAULT_FETCHER,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private call<T>(fn: () => Promise<T>): Promise<T> {
    return this.integrations ? this.integrations.call(FRANKFURTER_INTEGRATION.id, () => fn()) : fn();
  }

  private today(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private async cached(date: string, base: string, target: string): Promise<RateQuote | null> {
    const rows = await this.db.query<Row>(
      'SELECT rate_date, rate, source FROM exchange_rates WHERE rate_date = $1 AND base = $2 AND target = $3 LIMIT 1',
      [date, base, target],
    );
    const r = rows[0];
    return r ? { from: base, to: target, rate: Number(r.rate), rateDate: ymd(r.rate_date), source: r.source, requestedDate: date } : null;
  }

  /** 가장 가까운 이전 저장값 (maxDays 안) */
  private async cachedBefore(date: string, base: string, target: string, maxDays: number): Promise<RateQuote | null> {
    const rows = await this.db.query<Row>(
      `SELECT rate_date, rate, source FROM exchange_rates
       WHERE base = $1 AND target = $2 AND rate_date <= $3 AND rate_date >= $4
       ORDER BY rate_date DESC LIMIT 1`,
      [base, target, date, addDays(date, -maxDays)],
    );
    const r = rows[0];
    return r ? { from: base, to: target, rate: Number(r.rate), rateDate: ymd(r.rate_date), source: r.source, requestedDate: date } : null;
  }

  private async store(res: FrankfurterResponse, base: string, target: string): Promise<RateQuote> {
    const rate = res.rates[target];
    if (rate === undefined) throw new Error(`Frankfurter 응답에 ${target} 환율이 없습니다.`);
    await this.db.query(
      `INSERT INTO exchange_rates (rate_date, base, target, rate, source)
       VALUES ($1, $2, $3, $4, 'frankfurter')
       ON CONFLICT (rate_date, base, target) DO NOTHING`,
      [res.date, base, target, rate],
    );
    return { from: base, to: target, rate, rateDate: res.date, source: 'frankfurter', requestedDate: null };
  }

  /** from → to 환율. date 가 없거나 오늘 이후면 최신 */
  async quote(fromRaw: string, toRaw: string, date?: string | null): Promise<RateQuote> {
    const from = fromRaw.toUpperCase();
    const to = toRaw.toUpperCase();
    if (from === to) {
      return { from, to, rate: 1, rateDate: date ?? this.today(), source: 'same', requestedDate: date ?? null };
    }
    if (!date || date >= this.today()) return this.latest(from, to);

    const exact = await this.cached(date, from, to);
    if (exact) return exact;
    // 주말·휴일: 그 사이가 모두 환율 없는 날이면 저장된 직전 영업일 값을 그대로 쓴다
    const before = await this.cachedBefore(date, from, to, 4);
    if (before) {
      let d = date;
      let ok = true;
      while (d > before.rateDate) {
        if (!isNoRateDay(d)) { ok = false; break; }
        d = addDays(d, -1);
      }
      if (ok) return before;
    }
    try {
      const res = await this.call(() => this.fetcher.forDate(date, from, to));
      return { ...(await this.store(res, from, to)), requestedDate: date };
    } catch (err) {
      // 연결이 안 될 때: 4일 안의 저장값이 있으면 그것으로 (기준일이 그대로 보이므로 사용자가 알 수 있음)
      if (before) return before;
      throw err;
    }
  }

  private async latest(from: string, to: string): Promise<RateQuote> {
    const key = `${from}>${to}`;
    const memo = this.latestMemo.get(key);
    if (memo && this.now().getTime() - memo.at < 6 * 3_600_000) return memo.quote;
    try {
      const res = await this.call(() => this.fetcher.latest(from, to));
      const quote = await this.store(res, from, to);
      this.latestMemo.set(key, { at: this.now().getTime(), quote });
      return quote;
    } catch (err) {
      // 연결이 안 되면 저장된 가장 최근 값 (14일 안)
      const fallback = await this.cachedBefore(this.today(), from, to, 14);
      if (fallback) return { ...fallback, requestedDate: null };
      throw err;
    }
  }

  /** 금액 환산 (반올림: KRW·JPY 0자리, 나머지 2자리) */
  async convert(amount: number, from: string, to: string, date?: string | null): Promise<Conversion> {
    const quote = await this.quote(from, to, date);
    return { amount: roundMoney(amount * quote.rate, to), currency: to.toUpperCase(), quote };
  }
}
