import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { ConfirmPaymentDto, OccurrenceStatus, PaymentOccurrence, Subscription } from '../types/index.js';
import { addDays, daysInMonth, occurrences, parseSourceKey, sourceKeyOf, todayIn } from './schedule.js';
import type { RatesLike, SubscriptionService } from './service.js';

// ── 결제 예정 / 확정 (단계 14) ─────────────────────────────────────
//
// 예정: 구독 정보에서 계산 (schedule.ts). 예정일이 됐다고 아무것도 만들지 않는다.
// 확정: 사용자가 "결제됨"을 누르거나(confirm) 가계부 CSV 거래가 이 결제에 맞춰졌을 때(onLedgerMatched)
//       subscription_payments 에 (구독, 예정일) 한 줄 — UNIQUE 라서 두 번 눌러도 한 줄.
// 가계부: 확정 때 'subscription:payment' 이벤트를 보내고 가계부가 sourceKey 로 한 건만 만들거나 기존 거래에 연결.
//         가계부가 꺼져 있어 받는 곳이 없으면 "아직 기록 안 됨"으로 남기고, 서버가 다시 켜질 때·다시 누를 때 또 보낸다
//         (가계부가 같은 sourceKey 는 한 번만 만드므로 몇 번 보내도 한 건).

export interface EventBusLike {
  emit(event: string, payload: unknown): void;
  emitAsync?(event: string, payload: unknown): Promise<unknown[]>;
  on(event: string, handler: (payload: unknown) => unknown): () => void;
}

export interface LedgerCandidate {
  entryId: string;
  date: string;
  amount: number;
  currency: string;
  description: string;
  sourceKey: string | null;
}

/** 가계부가 ServiceRegistry 에 'ledger.links' 로 올리는 것 (덕 타이핑) */
export interface LedgerLinksLike {
  candidates(userId: string, q: { date: string; amount: number; currency: string; days?: number }): Promise<LedgerCandidate[]>;
}

type PaymentRow = {
  id: string;
  subscription_id: string;
  user_id: string;
  due_date: unknown;
  status: 'paid' | 'skipped';
  expected_amount: string | number;
  expected_currency: string;
  paid_date: unknown;
  paid_amount: string | number | null;
  paid_currency: string | null;
  settled_amount?: string | number | null;
  settled_currency?: string | null;
  ledger_mode: 'create' | 'link' | 'none';
  ledger_entry_id: string | null;
  confirmed_via: 'manual' | 'csv';
};

function d10(v: unknown): string {
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  return String(v).slice(0, 10);
}

/** 실제 청구 금액 정리 — 결제 통화와 같은 통화면 비움 (그냥 결제 금액이므로) */
function settledOf(
  paidCurrency: string,
  amount: string | number | null | undefined,
  currency: string | null | undefined,
): { settledAmount: number | null; settledCurrency: string | null } {
  if (amount == null || !currency) return { settledAmount: null, settledCurrency: null };
  const cur = currency.toUpperCase();
  const n = Number(amount);
  if (cur === paidCurrency.toUpperCase() || !(n > 0)) return { settledAmount: null, settledCurrency: null };
  const f = cur === 'KRW' || cur === 'JPY' ? 1 : 100;
  return { settledAmount: Math.round(n * f) / f, settledCurrency: cur };
}

export class PaymentError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PaymentError';
  }
}

export interface ConfirmResult {
  occurrence: PaymentOccurrence;
  /** 이미 결제됨이었는지 (두 번 눌렀을 때) */
  alreadyPaid: boolean;
  /** created: 새 거래 / linked: 기존 거래에 연결 / existing: 이미 가계부에 있음 / not-recorded: 가계부가 받지 못함 / none */
  ledger: { status: 'created' | 'linked' | 'existing' | 'not-recorded' | 'none'; entryId: string | null };
}

export class PaymentService {
  constructor(
    private readonly db: DbProvider,
    private readonly subs: SubscriptionService,
    private readonly deps: {
      eventBus?: EventBusLike;
      rates?: RatesLike;
      ledgerLinks?: () => LedgerLinksLike | undefined;
    } = {},
  ) {}

  // ── 조회 ────────────────────────────────────────────────────────

  private async rows(userId: string, from: string, to: string): Promise<PaymentRow[]> {
    return this.db.query<PaymentRow>(
      `SELECT * FROM subscription_payments WHERE user_id = $1 AND due_date >= $2 AND due_date <= $3`,
      [userId, from, to],
    );
  }

  private toOccurrence(
    sub: Subscription,
    zone: string,
    today: string,
    o: { dueDate: string; amount: number; currency: string },
    row: PaymentRow | undefined,
  ): PaymentOccurrence {
    const status: OccurrenceStatus = row ? row.status : o.dueDate <= today ? 'due' : 'upcoming';
    return {
      sourceKey: sourceKeyOf(sub.id, o.dueDate),
      subscriptionId: sub.id,
      serviceName: sub.serviceName,
      dueDate: o.dueDate,
      billingTimezone: zone,
      expectedAmount: row ? Number(row.expected_amount) : o.amount,
      expectedCurrency: row ? row.expected_currency : o.currency,
      status,
      paymentId: row?.id ?? null,
      paidDate: row?.paid_date ? d10(row.paid_date) : null,
      paidAmount: row?.paid_amount != null ? Number(row.paid_amount) : null,
      paidCurrency: row?.paid_currency ?? null,
      settledAmount: row?.settled_amount != null && row.settled_currency ? Number(row.settled_amount) : null,
      settledCurrency: row?.settled_amount != null && row.settled_currency ? row.settled_currency : null,
      ledgerMode: row?.ledger_mode ?? null,
      ledgerEntryId: row?.ledger_entry_id ?? null,
      confirmedVia: row?.confirmed_via ?? null,
    };
  }

  /** [from, to] 의 결제 (예정·확인 필요·결제됨·건너뜀). 일정이 바뀌어 예정에 없는 확정 결제도 넣는다 */
  async listOccurrences(userId: string, from: string, to: string, now = new Date()): Promise<PaymentOccurrence[]> {
    const subs = await this.subs.findAll(userId);
    const rows = await this.rows(userId, from, to);
    const out: PaymentOccurrence[] = [];
    for (const sub of subs) {
      const zone = await this.subs.billingZone(sub);
      const today = todayIn(zone, now);
      const input = await this.subs.scheduleInput(sub);
      const mine = rows.filter((r) => r.subscription_id === sub.id);
      const seen = new Set<string>();
      for (const o of occurrences(input, from, to)) {
        const row = mine.find((r) => d10(r.due_date) === o.dueDate);
        seen.add(o.dueDate);
        out.push(this.toOccurrence(sub, zone, today, o, row));
      }
      for (const r of mine) {
        const due = d10(r.due_date);
        if (seen.has(due)) continue;
        out.push(this.toOccurrence(sub, zone, today, { dueDate: due, amount: Number(r.expected_amount), currency: r.expected_currency }, r));
      }
    }
    return out.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.serviceName.localeCompare(b.serviceName)));
  }

  /**
   * 예정일이 지났는데 아직 확인하지 않은 결제 ("확인 필요" 목록).
   * - 지난 35일 안 (한 달 주기 + 여유). 더 지난 것은 캘린더에서 "확인 필요"로 보이고 거기서 확인할 수 있다.
   * - 구독을 등록하기 1주보다 전의 예정일은 묻지 않는다 (예전부터 쓰던 구독을 오늘 등록했을 때 지난 결제가 쏟아지지 않게,
   *   그러나 등록 직전에 막 결제된 것은 묻는다).
   */
  async pending(userId: string, now = new Date(), lookbackDays = 35): Promise<PaymentOccurrence[]> {
    const today = todayIn(await this.subs.userZone(userId), now);
    const list = await this.listOccurrences(userId, addDays(today, -lookbackDays), addDays(today, 2), now);
    const subs = await this.subs.findAll(userId);
    const addedOn = new Map<string, string>();
    for (const sub of subs) addedOn.set(sub.id, addDays(todayIn(await this.subs.billingZone(sub), new Date(sub.createdAt)), -7));
    return list.filter((o) => o.status === 'due' && o.dueDate >= (addedOn.get(o.subscriptionId) ?? ''));
  }

  async findOccurrence(userId: string, subscriptionId: string, dueDate: string, now = new Date()): Promise<PaymentOccurrence | null> {
    const sub = await this.subs.findById(userId, subscriptionId);
    if (!sub) return null;
    const list = await this.listOccurrences(userId, dueDate, dueDate, now);
    return list.find((o) => o.subscriptionId === subscriptionId) ?? null;
  }

  // ── 결제 캘린더 ──────────────────────────────────────────────────

  async calendar(userId: string, month: string, currency: string, now = new Date()) {
    const [y, m] = month.split('-').map(Number);
    const from = `${month}-01`;
    const to = `${month}-${String(daysInMonth(y ?? 1970, (m ?? 1) - 1)).padStart(2, '0')}`;
    const list = await this.listOccurrences(userId, from, to, now);
    const target = currency.toUpperCase();

    // 합계: 원통화별로 모은 뒤 환산 (예정은 예정일 환율, 미래면 최신 / 결제됨은 실제 결제일 환율)
    // 결제됨에 실제 청구 금액(해외 결제)이 적혀 있으면: 합계 통화와 같은 통화면 그 금액 그대로, 다른 통화면 그 금액을 환산
    type Bucket = { currency: string; amount: number; converted: number | null; rateDate: string | null; rate: number | null };
    type Item = { amount: number; currency: string; date: string; settled?: { amount: number; currency: string } | null };
    const sum = async (items: Item[]) => {
      let total = 0;
      let settledCount = 0;
      const buckets = new Map<string, Bucket>();
      const unconverted: { currency: string; amount: number }[] = [];
      for (const it of items) {
        const b = buckets.get(it.currency) ?? { currency: it.currency, amount: 0, converted: 0, rateDate: null, rate: null };
        b.amount += it.amount;
        let converted: number | null = it.currency === target ? it.amount : null;
        if (converted === null && it.settled && it.settled.currency === target) {
          converted = it.settled.amount;
          settledCount += 1;
        }
        if (converted === null && this.deps.rates) {
          const [amt, from] = it.settled ? [it.settled.amount, it.settled.currency] : [it.amount, it.currency];
          try {
            const c = await this.deps.rates.convert(amt, from, target, it.date);
            converted = c.amount;
            if (!it.settled) {
              b.rate = c.quote.rate;
              b.rateDate = c.quote.rateDate;
            }
          } catch {
            converted = null;
          }
        }
        if (converted === null) {
          b.converted = null;
          const u = unconverted.find((x) => x.currency === it.currency);
          if (u) u.amount += it.amount;
          else unconverted.push({ currency: it.currency, amount: it.amount });
        } else {
          total += converted;
          if (b.converted !== null) b.converted += converted;
        }
        buckets.set(it.currency, b);
      }
      return { currency: target, total, byCurrency: [...buckets.values()], unconverted, settledCount };
    };

    const expected = await sum(
      list.filter((o) => o.status !== 'skipped').map((o) => ({ amount: o.expectedAmount, currency: o.expectedCurrency, date: o.dueDate })),
    );
    const paid = await sum(
      list
        .filter((o) => o.status === 'paid')
        .map((o) => ({
          amount: o.paidAmount ?? o.expectedAmount,
          currency: o.paidCurrency ?? o.expectedCurrency,
          date: o.paidDate ?? o.dueDate,
          settled: o.settledAmount != null && o.settledCurrency ? { amount: o.settledAmount, currency: o.settledCurrency } : null,
        })),
    );
    return {
      month,
      from,
      to,
      today: todayIn(await this.subs.userZone(userId), now),
      occurrences: list,
      totals: {
        expected,
        paid,
        counts: {
          upcoming: list.filter((o) => o.status === 'upcoming').length,
          due: list.filter((o) => o.status === 'due').length,
          paid: list.filter((o) => o.status === 'paid').length,
          skipped: list.filter((o) => o.status === 'skipped').length,
        },
      },
    };
  }

  // ── 확정 ────────────────────────────────────────────────────────

  private async getRow(subscriptionId: string, dueDate: string): Promise<PaymentRow | undefined> {
    const rows = await this.db.query<PaymentRow>(
      `SELECT * FROM subscription_payments WHERE subscription_id = $1 AND due_date = $2`,
      [subscriptionId, dueDate],
    );
    return rows[0];
  }

  /** 가계부에 보낸다. 받는 쪽이 돌려준 entryId (받는 곳이 없으면 null) */
  private async sendToLedger(
    sub: Subscription,
    occ: PaymentOccurrence,
    paid: { date: string; amount: number; currency: string; settledAmount?: number | null; settledCurrency?: string | null },
    linkEntryId: string | null,
  ): Promise<{ entryId: string | null; created: boolean; linked: boolean } | null> {
    const bus = this.deps.eventBus;
    if (!bus) return null;
    const payload = {
      sourceKey: occ.sourceKey,
      subscriptionId: sub.id,
      userId: sub.userId,
      serviceName: sub.serviceName,
      amount: paid.amount,
      currency: paid.currency,
      date: paid.date,
      dueDate: occ.dueDate,
      linkEntryId,
      settledAmount: paid.settledAmount ?? null,
      settledCurrency: paid.settledCurrency ?? null,
      priceHistoryId: null,
    };
    if (!bus.emitAsync) {
      bus.emit('subscription:payment', payload);
      return null;
    }
    const results = await bus.emitAsync('subscription:payment', payload);
    for (const r of results) {
      if (r && typeof r === 'object' && typeof (r as { entryId?: unknown }).entryId === 'string') {
        const x = r as { entryId: string; created?: boolean; linked?: boolean };
        return { entryId: x.entryId, created: Boolean(x.created), linked: Boolean(x.linked) };
      }
    }
    return null;
  }

  /** "결제됨" — 같은 결제는 몇 번 눌러도 한 줄, 가계부에도 한 건 */
  async confirm(userId: string, subscriptionId: string, dto: ConfirmPaymentDto, now = new Date()): Promise<ConfirmResult> {
    const sub = await this.subs.findById(userId, subscriptionId);
    if (!sub) throw new PaymentError(404, 'NOT_FOUND', '구독을 찾을 수 없습니다.');
    const occ = await this.findOccurrence(userId, subscriptionId, dto.dueDate, now);
    if (!occ) throw new PaymentError(400, 'NOT_SCHEDULED', `${dto.dueDate}은(는) 이 구독의 결제 예정일이 아닙니다.`);

    const before = await this.getRow(subscriptionId, dto.dueDate);
    const alreadyPaid = before?.status === 'paid';
    const paid = alreadyPaid
      ? {
          date: before?.paid_date ? d10(before.paid_date) : dto.dueDate,
          amount: Number(before?.paid_amount ?? occ.expectedAmount),
          currency: before?.paid_currency ?? occ.expectedCurrency,
          ...settledOf(before?.paid_currency ?? occ.expectedCurrency, before?.settled_amount, before?.settled_currency),
        }
      : {
          date: dto.paidDate ?? dto.dueDate,
          amount: dto.amount ?? occ.expectedAmount,
          currency: dto.currency ?? occ.expectedCurrency,
          ...settledOf(dto.currency ?? occ.expectedCurrency, dto.settledAmount, dto.settledCurrency),
        };

    // 이미 결제됨 + 가계부 연결도 있음 → 아무것도 안 함
    if (alreadyPaid && before?.ledger_entry_id) {
      return { occurrence: occ, alreadyPaid: true, ledger: { status: 'existing', entryId: before.ledger_entry_id } };
    }

    const stamp = new Date().toISOString();
    const mode = dto.ledger;
    let inserted = false;
    if (!before) {
      const ins = await this.db.query<{ id: string }>(
        `INSERT INTO subscription_payments
           (subscription_id, user_id, due_date, status, expected_amount, expected_currency,
            paid_date, paid_amount, paid_currency, ledger_mode, confirmed_via, created_at, updated_at,
            settled_amount, settled_currency)
         VALUES ($1,$2,$3,'paid',$4,$5,$6,$7,$8,$9,'manual',$10,$10,$11,$12)
         ON CONFLICT (subscription_id, due_date) DO NOTHING
         RETURNING id`,
        [
          subscriptionId, userId, dto.dueDate, occ.expectedAmount, occ.expectedCurrency, paid.date, paid.amount, paid.currency, mode, stamp,
          paid.settledAmount, paid.settledCurrency,
        ],
      );
      inserted = ins.length > 0;
      if (!inserted) {
        // 동시에 누른 다른 요청이 먼저 넣음 → 그 결과를 그대로 (한 줄만)
        const again = await this.getRow(subscriptionId, dto.dueDate);
        const occNow = (await this.findOccurrence(userId, subscriptionId, dto.dueDate, now)) ?? occ;
        if (again?.ledger_entry_id || again?.ledger_mode === 'none' || mode === 'none') {
          return { occurrence: occNow, alreadyPaid: true, ledger: { status: again?.ledger_entry_id ? 'existing' : 'none', entryId: again?.ledger_entry_id ?? null } };
        }
      }
    } else if (!alreadyPaid) {
      // 건너뜀 → 결제됨
      await this.db.query(
        `UPDATE subscription_payments SET status = 'paid', paid_date = $1, paid_amount = $2, paid_currency = $3,
           ledger_mode = $4, confirmed_via = 'manual', updated_at = $5, settled_amount = $7, settled_currency = $8
         WHERE id = $6`,
        [paid.date, paid.amount, paid.currency, mode, stamp, before.id, paid.settledAmount, paid.settledCurrency],
      );
    } else if (mode !== 'none' && before.ledger_mode === 'none') {
      // 결제됨인데 가계부 기록이 없음 → 이번에 기록
      await this.db.query(`UPDATE subscription_payments SET ledger_mode = $1, updated_at = $2 WHERE id = $3`, [mode, stamp, before.id]);
    }

    if (mode === 'none') {
      const occNow = (await this.findOccurrence(userId, subscriptionId, dto.dueDate, now)) ?? occ;
      return { occurrence: occNow, alreadyPaid, ledger: { status: 'none', entryId: null } };
    }

    let result: Awaited<ReturnType<PaymentService['sendToLedger']>>;
    try {
      result = await this.sendToLedger(sub, occ, paid, mode === 'link' ? dto.entryId ?? null : null);
    } catch (err) {
      // 연결 실패(이미 다른 결제에 연결된 거래 등) → 이번에 만든 확정을 되돌린다
      if (inserted) await this.db.query(`DELETE FROM subscription_payments WHERE subscription_id = $1 AND due_date = $2`, [subscriptionId, dto.dueDate]);
      else if (before && !alreadyPaid) {
        await this.db.query(`UPDATE subscription_payments SET status = $1, ledger_mode = $2 WHERE id = $3`, [before.status, before.ledger_mode, before.id]);
      }
      throw new PaymentError(409, 'LEDGER_LINK_FAILED', (err as Error).message || '가계부 거래에 연결하지 못했습니다.');
    }

    if (result?.entryId) {
      await this.db.query(
        `UPDATE subscription_payments SET ledger_entry_id = $1, updated_at = $2 WHERE subscription_id = $3 AND due_date = $4`,
        [result.entryId, new Date().toISOString(), subscriptionId, dto.dueDate],
      );
    }
    const occNow = (await this.findOccurrence(userId, subscriptionId, dto.dueDate, now)) ?? occ;
    return {
      occurrence: occNow,
      alreadyPaid,
      ledger: result?.entryId
        ? { status: result.created ? 'created' : result.linked ? 'linked' : 'existing', entryId: result.entryId }
        : { status: 'not-recorded', entryId: null },
    };
  }

  /** "이번엔 결제 안 됨" (무료 기간 등) — 결제됨이면 바꾸지 않음 */
  async skip(userId: string, subscriptionId: string, dueDate: string, now = new Date()): Promise<PaymentOccurrence> {
    const occ = await this.findOccurrence(userId, subscriptionId, dueDate, now);
    if (!occ) throw new PaymentError(400, 'NOT_SCHEDULED', `${dueDate}은(는) 이 구독의 결제 예정일이 아닙니다.`);
    if (occ.status === 'paid') throw new PaymentError(409, 'ALREADY_PAID', '이미 결제됨으로 확인한 결제입니다. 먼저 확인을 취소하세요.');
    const stamp = new Date().toISOString();
    await this.db.query(
      `INSERT INTO subscription_payments
         (subscription_id, user_id, due_date, status, expected_amount, expected_currency, ledger_mode, confirmed_via, created_at, updated_at)
       VALUES ($1,$2,$3,'skipped',$4,$5,'none','manual',$6,$6)
       ON CONFLICT (subscription_id, due_date) DO NOTHING`,
      [subscriptionId, userId, dueDate, occ.expectedAmount, occ.expectedCurrency, stamp],
    );
    return (await this.findOccurrence(userId, subscriptionId, dueDate, now)) ?? occ;
  }

  /**
   * 확인 취소 — 결제됨·건너뜀 표시를 지운다. 가계부 거래는 지우지 않는다(남은 거래는 가계부에서 직접 정리).
   * 다시 결제됨을 누르면 가계부는 같은 결제의 기존 거래를 그대로 쓴다 (새로 만들지 않음).
   */
  async undo(userId: string, subscriptionId: string, dueDate: string, now = new Date()): Promise<PaymentOccurrence | null> {
    const sub = await this.subs.findById(userId, subscriptionId);
    if (!sub) throw new PaymentError(404, 'NOT_FOUND', '구독을 찾을 수 없습니다.');
    await this.db.query(`DELETE FROM subscription_payments WHERE subscription_id = $1 AND due_date = $2 AND user_id = $3`, [subscriptionId, dueDate, userId]);
    return this.findOccurrence(userId, subscriptionId, dueDate, now);
  }

  /** 확인 창에 보일 가계부 후보 (같은 통화·비슷한 금액·예정일 ±days) */
  async ledgerCandidates(userId: string, subscriptionId: string, dueDate: string, q: { amount?: number; currency?: string; date?: string } = {}) {
    const occ = await this.findOccurrence(userId, subscriptionId, dueDate);
    if (!occ) throw new PaymentError(400, 'NOT_SCHEDULED', `${dueDate}은(는) 이 구독의 결제 예정일이 아닙니다.`);
    const links = this.deps.ledgerLinks?.();
    if (!links) return { available: false, candidates: [] as LedgerCandidate[] };
    const candidates = await links.candidates(userId, {
      date: q.date ?? dueDate,
      amount: q.amount ?? occ.expectedAmount,
      currency: q.currency ?? occ.expectedCurrency,
      days: 5,
    });
    return { available: true, candidates };
  }

  // ── 가계부 쪽에서 온 이벤트 ─────────────────────────────────────

  /** 가계부 CSV 거래가 이 결제에 맞춰짐 → 결제됨 (이미 결제됨이면 연결만 맞춤). 몇 번 와도 한 줄 */
  async onLedgerMatched(p: { sourceKey: string; userId: string; entryId: string; date: string; amount: number; currency: string }): Promise<boolean> {
    const key = parseSourceKey(p.sourceKey);
    if (!key) return false;
    const sub = await this.subs.findById(p.userId, key.subscriptionId);
    if (!sub) return false;
    const occ = await this.findOccurrence(p.userId, key.subscriptionId, key.dueDate);
    const stamp = new Date().toISOString();
    const ins = await this.db.query<{ id: string }>(
      `INSERT INTO subscription_payments
         (subscription_id, user_id, due_date, status, expected_amount, expected_currency,
          paid_date, paid_amount, paid_currency, ledger_mode, ledger_entry_id, confirmed_via, created_at, updated_at)
       VALUES ($1,$2,$3,'paid',$4,$5,$6,$7,$8,'link',$9,'csv',$10,$10)
       ON CONFLICT (subscription_id, due_date) DO NOTHING
       RETURNING id`,
      [
        key.subscriptionId, p.userId, key.dueDate,
        occ?.expectedAmount ?? p.amount, occ?.expectedCurrency ?? p.currency,
        p.date, p.amount, p.currency, p.entryId, stamp,
      ],
    );
    if (ins.length === 0) {
      // 이미 줄이 있음: 건너뜀이면 결제됨으로, 결제됨이면 가계부 연결만 맞춘다 (금액은 사용자가 확인한 값 그대로)
      await this.db.query(
        `UPDATE subscription_payments
           SET status = 'paid', ledger_entry_id = $1,
               ledger_mode = CASE WHEN ledger_mode = 'none' THEN 'link' ELSE ledger_mode END,
               paid_date = COALESCE(paid_date, $2), paid_amount = COALESCE(paid_amount, $3), paid_currency = COALESCE(paid_currency, $4),
               updated_at = $5
         WHERE subscription_id = $6 AND due_date = $7`,
        [p.entryId, p.date, p.amount, p.currency, stamp, key.subscriptionId, key.dueDate],
      );
    }
    return true;
  }

  /** 가계부 거래가 지워짐 → 그 거래를 가리키던 결제의 연결만 끊는다 (결제됨은 그대로, 다시 만들지 않음) */
  async onLedgerEntryDeleted(p: { entryId: string; userId: string }): Promise<void> {
    await this.db.query(
      `UPDATE subscription_payments SET ledger_entry_id = NULL, ledger_mode = 'none', updated_at = $1
       WHERE user_id = $2 AND ledger_entry_id = $3`,
      [new Date().toISOString(), p.userId, p.entryId],
    );
  }

  /** 결제됨인데 가계부가 받지 못한 것(그때 가계부가 꺼져 있었음 등)을 다시 보낸다. 다시 보낸 수 */
  async resendUnrecorded(): Promise<number> {
    const rows = await this.db.query<PaymentRow>(
      `SELECT * FROM subscription_payments WHERE status = 'paid' AND ledger_mode = 'create' AND ledger_entry_id IS NULL`,
    );
    let sent = 0;
    for (const r of rows) {
      const sub = await this.subs.findById(r.user_id, r.subscription_id);
      if (!sub) continue;
      const occ = await this.findOccurrence(r.user_id, r.subscription_id, d10(r.due_date));
      if (!occ) continue;
      const result = await this.sendToLedger(
        sub,
        occ,
        {
          date: r.paid_date ? d10(r.paid_date) : occ.dueDate,
          amount: Number(r.paid_amount ?? occ.expectedAmount),
          currency: r.paid_currency ?? occ.expectedCurrency,
          ...settledOf(r.paid_currency ?? occ.expectedCurrency, r.settled_amount, r.settled_currency),
        },
        null,
      ).catch(() => null);
      if (result?.entryId) {
        await this.db.query(`UPDATE subscription_payments SET ledger_entry_id = $1, updated_at = $2 WHERE id = $3`, [result.entryId, new Date().toISOString(), r.id]);
        sent += 1;
      }
    }
    return sent;
  }
}
