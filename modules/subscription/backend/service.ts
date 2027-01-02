import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type {
  BillingCycle,
  CreateHistoryEventDto,
  CreateNoteDto,
  CreateSubscriptionDto,
  CumulativePeriod,
  CumulativeResult,
  HistoryEvent,
  HistoryEventType,
  StatusHistoryEntry,
  Subscription,
  SubscriptionCurrency,
  SubscriptionNote,
  SubscriptionStatus,
  SubscriptionSummary,
  UpdateSubscriptionDto,
} from '../types/index.js';
import {
  activeWindows,
  addDays,
  diffDays,
  dueDatesBetween,
  isValidTimezone,
  occurrences,
  priceOn,
  serverTimezone,
  todayIn,
  type ScheduleInput,
} from './schedule.js';

// ── 날짜 유틸 ────────────────────────────────────────────────────

/** DB DATE 컬럼을 YYYY-MM-DD 문자열로 정규화 (Date 객체·문자열 모두 처리) */
function parseDateField(v: unknown): string {
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

/** 그 통화의 가장 작은 단위로 반올림 (원·엔은 1, 나머지는 0.01) */
function roundMoney(n: number, currency: string): number {
  const unit = currency === 'KRW' || currency === 'JPY' ? 1 : 100;
  return Math.round(n * unit) / unit;
}

/**
 * 다음 결제일: `today` 다음 날부터 처음 오는 결제일 (시작일이 아직 안 왔으면 시작일부터).
 * 연 결제의 달은 시작일의 달 — 등록하거나 고친 날의 달이 아니다 (누적·캘린더가 이 달을 따라간다).
 */
function calcNextPaymentDate(
  sub: { billingDay: number; billingCycle: BillingCycle; startedAt: string },
  today: string,
): string {
  const tomorrow = addDays(today, 1);
  const from = sub.startedAt > tomorrow ? sub.startedAt : tomorrow;
  // 연 결제도 한 번은 들어오게 넉넉히 2년
  return dueDatesBetween(sub, from, addDays(from, 731))[0]!;
}

/** 오늘 적용되는 가격 기록 (같은 날이면 나중에 적은 것). 모두 앞날이면 가장 먼저 오는 것 — `history` 는 적용일 차례 */
function priceNow(history: HistoryEvent[], today: string): HistoryEvent | null {
  const prices = history.filter((h) => (h.eventType === 'price_change' || h.eventType === 'plan_change') && h.amount !== null);
  return prices.filter((p) => p.effectiveDate <= today).pop() ?? prices[0] ?? null;
}

interface StatusRecord {
  /** 이력(price_history)에 적은 것이면 그 기록 */
  event: HistoryEvent | null;
  date: string;
  status: SubscriptionStatus;
}

/**
 * 해지/재개 기록 (날짜 차례, 같은 날이면 적은 차례). 두 곳에 남는다: 이력(price_history 의 cancelled/resumed — 화면이 직접 추가,
 * 예전 기록은 여기만)과 상태 이력(subscription_status_history — PUT 으로 isActive 를 바꾸면 서버가 남김).
 * 켜고 끄기 단추는 둘 다 남기지만 같은 상태가 이어지는 것이라 계산에는 영향이 없다.
 */
function statusRecords(history: HistoryEvent[], statuses: StatusHistoryEntry[]): StatusRecord[] {
  const all = [
    ...statuses.map((s) => ({ event: null, date: s.changedAt, status: s.status, at: s.createdAt })),
    ...history
      .filter((h) => h.eventType === 'cancelled' || h.eventType === 'resumed')
      .map((h) => ({ event: h, date: h.effectiveDate, status: h.eventType === 'cancelled' ? ('cancelled' as const) : ('active' as const), at: h.createdAt })),
  ];
  return all
    .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : new Date(a.at).getTime() - new Date(b.at).getTime()))
    .map(({ event, date, status }) => ({ event, date, status }));
}

// ── SubscriptionService ───────────────────────────────────────────

/** 환율 환산 (Core services.exchangeRates — 덕 타이핑) */
export interface RatesLike {
  convert(
    amount: number,
    from: string,
    to: string,
    date?: string | null,
  ): Promise<{ amount: number; currency: string; quote: { rate: number; rateDate: string; source: string } }>;
}

export class SubscriptionService {
  constructor(
    private readonly db: DbProvider,
    /** 사용자 시간대 (Core services.prefs — 없으면 서버 시간대) */
    private readonly tzOf?: (userId: string) => Promise<string | null>,
  ) {}

  // ── 구독 CRUD ─────────────────────────────────────────────────

  async create(userId: string, dto: CreateSubscriptionDto): Promise<Subscription> {
    const today = todayIn(await this.zoneFor(userId, dto.billingTimezone));
    const startedAt = dto.startedAt ?? today;
    const nextPaymentDate = calcNextPaymentDate({ billingDay: dto.billingDay, billingCycle: dto.billingCycle, startedAt }, today);
    const tags = JSON.stringify(dto.tags ?? []);

    const rows = await this.db.query<Record<string, unknown>>(
      `INSERT INTO subscription_services
         (user_id, service_name, current_amount, currency, billing_cycle, billing_day,
          started_at, next_payment_date, is_active, category, description, url, tags, billing_timezone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [
        userId,
        dto.serviceName,
        dto.currentAmount,
        dto.currency,
        dto.billingCycle,
        dto.billingDay,
        startedAt,
        nextPaymentDate,
        true,
        dto.category ?? null,
        dto.description ?? null,
        dto.url ?? null,
        tags,
        dto.billingTimezone ?? null,
      ],
    );

    const sub = this.mapRow(rows[0]);

    // 초기 가격을 히스토리에 기록 (구독 시작일 기준)
    await this.addHistoryEvent(userId, sub.id, {
      eventType: 'price_change',
      effectiveDate: startedAt,
      amount: dto.currentAmount,
      currency: dto.currency,
      reason: '최초 등록',
    });

    // 초기 활성 상태 기록
    await this.recordStatusChange(sub.id, 'active', startedAt);

    return sub;
  }

  async findAll(userId: string): Promise<Subscription[]> {
    // 같은 시각에 만든 것도 늘 같은 순서로 (SQLite 는 1/1000초까지만 적는다)
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_services WHERE user_id = $1 ORDER BY created_at DESC, id`,
      [userId],
    );
    return rows.map((r) => this.mapRow(r));
  }

  async findById(userId: string, id: string): Promise<Subscription | null> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_services WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return rows.length ? this.mapRow(rows[0]) : null;
  }

  async update(userId: string, id: string, dto: UpdateSubscriptionDto): Promise<Subscription | null> {
    const existing = await this.findById(userId, id);
    if (!existing) return null;

    const billingDay = dto.billingDay ?? existing.billingDay;
    const billingCycle = dto.billingCycle ?? existing.billingCycle;
    const startedAt = dto.startedAt ?? existing.startedAt;
    const billingTimezone = dto.billingTimezone !== undefined ? dto.billingTimezone : existing.billingTimezone;
    const today = todayIn(await this.zoneFor(userId, billingTimezone));
    // 다음 결제일 재계산 조건 (수정 창은 안 바꾼 값도 함께 보내므로 값이 정말 바뀌었는지 본다):
    //  1) billingDay / billingCycle / startedAt 변경
    //  2) 구독 재개 (isActive false → true): 오늘 기준으로 다음 결제일 재산정
    //  3) 수정 창에서 저장(시작일을 함께 보냄)한 연 결제의 다음 결제일이 시작일과 다른 달: 예전에 등록한 달로 잘못 잡힌 것을
    //     맞춘다. 사용자가 저장할 때만 — 켜고 끄기나 예약 작업이 몰래 바꾸지 않는다
    const isResuming = dto.isActive === true && !existing.isActive;
    const scheduleChanged =
      billingDay !== existing.billingDay || billingCycle !== existing.billingCycle || startedAt !== existing.startedAt;
    const wrongMonth =
      billingCycle === 'yearly' && dto.startedAt !== undefined && existing.nextPaymentDate.slice(5, 7) !== startedAt.slice(5, 7);
    const nextPaymentDate =
      scheduleChanged || isResuming || wrongMonth
        ? calcNextPaymentDate({ billingDay, billingCycle, startedAt }, today)
        : existing.nextPaymentDate;

    // cancelled_at: undefined → 기존 값 유지 / null → 명시적 null 설정 / 날짜 → 업데이트
    const cancelledAt = dto.cancelledAt !== undefined ? dto.cancelledAt : existing.cancelledAt;

    const tags = dto.tags !== undefined ? JSON.stringify(dto.tags) : undefined;

    const rows = await this.db.query<Record<string, unknown>>(
      `UPDATE subscription_services SET
         service_name      = COALESCE($3, service_name),
         current_amount    = COALESCE($4, current_amount),
         currency          = COALESCE($5, currency),
         billing_cycle     = COALESCE($6, billing_cycle),
         billing_day       = COALESCE($7, billing_day),
         next_payment_date = $8,
         is_active         = COALESCE($9, is_active),
         cancelled_at      = $10,
         category          = $11,
         description       = $12,
         url               = $13,
         tags              = COALESCE($14, tags),
         billing_timezone  = $15,
         started_at        = $16,
         updated_at        = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [
        id,
        userId,
        dto.serviceName ?? null,
        dto.currentAmount ?? null,
        dto.currency ?? null,
        dto.billingCycle ?? null,
        dto.billingDay ?? null,
        nextPaymentDate,
        dto.isActive ?? null,
        cancelledAt,
        // undefined → 그대로 / null·빈 글 → 비움
        dto.category !== undefined ? dto.category || null : existing.category,
        dto.description !== undefined ? dto.description || null : existing.description,
        dto.url !== undefined ? dto.url || null : existing.url,
        tags ?? null,
        // undefined → 그대로 / null → 사용자 시간대로 되돌림
        billingTimezone,
        startedAt,
      ],
    );
    if (startedAt !== existing.startedAt) await this.moveStartRecords(id, existing.startedAt, startedAt);

    const updated = rows.length ? this.mapRow(rows[0]) : null;

    // isActive 전환 시 상태 이력 기록
    if (updated && dto.isActive !== undefined && dto.isActive !== existing.isActive) {
      const changedAt = dto.isActive === false
        ? (dto.cancelledAt ?? today)
        : today;
      await this.recordStatusChange(id, dto.isActive ? 'active' : 'cancelled', changedAt);
    }

    return updated;
  }

  /** 시작일을 고치면 등록할 때 시작일로 적어 둔 첫 가격·첫 상태 기록도 함께 옮긴다 (누적 비용이 첫 가격부터 세므로) */
  private async moveStartRecords(id: string, from: string, to: string): Promise<void> {
    const [firstPrice] = (await this.getHistory(id)).filter((h) => h.eventType === 'price_change');
    if (firstPrice?.effectiveDate === from) {
      await this.db.query('UPDATE subscription_price_history SET effective_date = $1 WHERE id = $2', [to, firstPrice.id]);
    }
    const [firstStatus] = await this.getStatusHistory(id);
    if (firstStatus?.status === 'active' && firstStatus.changedAt === from) {
      await this.db.query('UPDATE subscription_status_history SET changed_at = $1 WHERE id = $2', [to, firstStatus.id]);
    }
  }

  async delete(userId: string, id: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      `DELETE FROM subscription_services WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, userId],
    );
    return rows.length > 0;
  }

  // ── 히스토리 이벤트 ──────────────────────────────────────────

  async addHistoryEvent(
    userId: string,
    subscriptionId: string,
    dto: CreateHistoryEventDto,
  ): Promise<HistoryEvent> {
    const sub = await this.findById(userId, subscriptionId);
    if (!sub) throw new Error('Forbidden');

    const isAmountEvent = dto.eventType === 'price_change' || dto.eventType === 'plan_change';
    const rows = await this.db.query<Record<string, unknown>>(
      `INSERT INTO subscription_price_history
         (subscription_id, event_type, effective_date, amount, currency, reason, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING *`,
      [
        subscriptionId,
        dto.eventType,
        dto.effectiveDate,
        isAmountEvent ? (dto.amount ?? 0) : 0,
        isAmountEvent ? (dto.currency ?? 'KRW') : 'KRW',
        dto.reason ?? null,
        dto.note ?? null,
      ],
    );

    // 지난 가격을 뒤늦게 적었거나(더 나중 가격이 이미 있음) 앞날의 가격이면(applyArrived 가 그날 반영) 지금 금액은 그대로 둔다
    const added = this.mapHistoryRow(rows[0]);
    const today = todayIn(await this.billingZone(sub));
    if (isAmountEvent) {
      const now = priceNow(await this.getHistory(subscriptionId), today);
      if (now?.effectiveDate === added.effectiveDate) await this.setCurrentPrice(subscriptionId, added);
    }
    // 해지·재개도 같은 규칙: 지금 상태를 정하는 마지막 기록일 때만 구독을 끄거나 켠다
    const last = await this.statusNow(subscriptionId, today);
    if (last?.event?.id === added.id) await this.setActive(sub, last, today);

    return added;
  }

  /** 오늘까지의 해지/재개 기록 중 마지막 것 */
  private async statusNow(subscriptionId: string, today: string): Promise<StatusRecord | null> {
    const all = statusRecords(await this.getHistory(subscriptionId), await this.getStatusHistory(subscriptionId));
    return all.filter((s) => s.date <= today).pop() ?? null;
  }

  /** 기록에 맞춰 구독을 끄거나 켠다 (이미 그 상태면 그대로). 바꿨는지 돌려준다 */
  private async setActive(sub: Subscription, to: StatusRecord, today: string): Promise<boolean> {
    const active = to.status === 'active';
    if (active === sub.isActive) return false;
    await this.db.query(
      `UPDATE subscription_services
       SET is_active = $1, cancelled_at = $2, next_payment_date = $3, updated_at = NOW()
       WHERE id = $4`,
      [active, active ? null : to.date, active ? calcNextPaymentDate(sub, today) : sub.nextPaymentDate, sub.id],
    );
    return true;
  }

  private async setCurrentPrice(subscriptionId: string, price: HistoryEvent): Promise<void> {
    await this.db.query(
      `UPDATE subscription_services
       SET current_amount = $1, currency = COALESCE($2, currency), updated_at = NOW()
       WHERE id = $3`,
      [price.amount, price.currency, subscriptionId],
    );
  }

  async getHistory(subscriptionId: string): Promise<HistoryEvent[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_price_history
       WHERE subscription_id = $1
       ORDER BY effective_date ASC, created_at ASC`,
      [subscriptionId],
    );
    return rows.map((r) => this.mapHistoryRow(r));
  }

  async deleteHistoryEvent(userId: string, subscriptionId: string, historyId: string): Promise<boolean> {
    const sub = await this.findById(userId, subscriptionId);
    if (!sub) throw new Error('Forbidden');

    const today = todayIn(await this.billingZone(sub));
    const before = priceNow(await this.getHistory(subscriptionId), today);
    const statusBefore = await this.statusNow(subscriptionId, today);
    const rows = await this.db.query<{ id: string }>(
      `DELETE FROM subscription_price_history
       WHERE id = $1 AND subscription_id = $2
       RETURNING id`,
      [historyId, subscriptionId],
    );
    // 지금 금액을 정한 가격 기록을 지웠으면 바로 앞 가격으로 되돌린다 (남은 가격이 없으면 그대로)
    if (rows.length > 0 && before?.id === historyId) {
      const left = priceNow(await this.getHistory(subscriptionId), today);
      if (left) await this.setCurrentPrice(subscriptionId, left);
    }
    // 지금 상태를 정한 해지·재개 기록을 지웠으면 바로 앞 상태로 되돌린다 (단추로 끈 구독은 상태 이력이 따로 남아 그대로)
    if (rows.length > 0 && statusBefore?.event?.id === historyId) {
      const left = await this.statusNow(subscriptionId, today);
      if (left) await this.setActive(sub, left, today);
    }
    return rows.length > 0;
  }

  /** @deprecated getHistory 사용 */
  async getPriceHistory(subscriptionId: string): Promise<HistoryEvent[]> {
    return this.getHistory(subscriptionId);
  }

  // ── 메모 ──────────────────────────────────────────────────────

  async getNotes(subscriptionId: string): Promise<SubscriptionNote[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_notes WHERE subscription_id = $1 ORDER BY created_at DESC`,
      [subscriptionId],
    );
    return rows.map((r) => this.mapNoteRow(r));
  }

  async addNote(subscriptionId: string, dto: CreateNoteDto): Promise<SubscriptionNote> {
    const rows = await this.db.query<Record<string, unknown>>(
      `INSERT INTO subscription_notes (subscription_id, content) VALUES ($1, $2) RETURNING *`,
      [subscriptionId, dto.content.trim()],
    );
    return this.mapNoteRow(rows[0]);
  }

  async deleteNote(subscriptionId: string, noteId: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      `DELETE FROM subscription_notes WHERE id = $1 AND subscription_id = $2 RETURNING id`,
      [noteId, subscriptionId],
    );
    return rows.length > 0;
  }

  // ── 일정 계산용 입력 (가격 이력·해지/재개 포함) ──────────────────

  async scheduleInput(sub: Subscription, history?: HistoryEvent[]): Promise<ScheduleInput> {
    const all = history ?? (await this.getHistory(sub.id));
    return {
      billingDay: sub.billingDay,
      billingCycle: sub.billingCycle,
      startedAt: sub.startedAt,
      nextPaymentDate: sub.nextPaymentDate,
      isActive: sub.isActive,
      cancelledAt: sub.cancelledAt,
      currentAmount: sub.currentAmount,
      currency: sub.currency,
      prices: all
        .filter((h) => (h.eventType === 'price_change' || h.eventType === 'plan_change') && h.amount !== null)
        .map((h) => ({ effectiveDate: h.effectiveDate, amount: h.amount ?? 0, currency: h.currency ?? sub.currency })),
      statuses: statusRecords(all, await this.getStatusHistory(sub.id)),
    };
  }

  /** 사용자 시간대 (개인 설정 → 서버) — 화면의 "오늘" */
  async userZone(userId: string): Promise<string> {
    const userTz = this.tzOf ? await this.tzOf(userId).catch(() => null) : null;
    return isValidTimezone(userTz) ? userTz : serverTimezone();
  }

  /** 이 구독의 청구 시간대 (구독 → 사용자 → 서버) */
  async billingZone(sub: Subscription): Promise<string> {
    return this.zoneFor(sub.userId, sub.billingTimezone);
  }

  private async zoneFor(userId: string, billingTimezone: string | null | undefined): Promise<string> {
    return isValidTimezone(billingTimezone) ? billingTimezone : this.userZone(userId);
  }

  // ── 누적 결제 금액 ────────────────────────────────────────────
  //
  // "예상 누적": 시작일부터 오늘(청구 시간대)까지 일정상 결제됐어야 할 금액 (해지 기간 제외, 가격 이력 반영).
  // "확인된 결제": 사용자가 결제됨을 누르거나 CSV 로 맞춘 결제만 (subscription_payments). 같은 결제는 한 줄뿐.

  async getCumulative(userId: string, id: string, now = new Date()): Promise<CumulativeResult | null> {
    const sub = await this.findById(userId, id);
    if (!sub) return null;

    const allHistory = await this.getHistory(id);
    const input = await this.scheduleInput(sub, allHistory);
    if (input.prices.length === 0) return null;

    const today = todayIn(await this.billingZone(sub), now);
    const occ = occurrences(input, sub.startedAt, today);
    const windows = activeWindows(input);
    const activeDays = windows.reduce((sum, w) => {
      const end = w.to === null || w.to > today ? today : w.to;
      return sum + Math.max(diffDays(w.from, end), 0);
    }, 0);

    const prices = [...input.prices].sort((a, b) => (a.effectiveDate < b.effectiveDate ? -1 : 1));
    const periods: CumulativePeriod[] = prices.map((p, i) => {
      const end = prices[i + 1]?.effectiveDate ?? null;
      const inPeriod = occ.filter((o) => o.dueDate >= p.effectiveDate && (end === null || o.dueDate < end));
      return {
        effectiveDate: p.effectiveDate,
        endDate: end,
        amount: p.amount,
        currency: p.currency as SubscriptionCurrency,
        paymentCount: inPeriod.length,
        periodTotal: roundMoney(inPeriod.reduce((s, o) => s + o.amount, 0), p.currency),
      };
    });

    const byCurrency = new Map<string, number>();
    for (const o of occ) byCurrency.set(o.currency, (byCurrency.get(o.currency) ?? 0) + o.amount);
    const totalSub = byCurrency.get(sub.currency) ?? 0;

    const confirmedRows = await this.db.query<{ paid_amount: string | number | null; paid_currency: string | null }>(
      `SELECT paid_amount, paid_currency FROM subscription_payments WHERE subscription_id = $1 AND status = $2`,
      [id, 'paid'],
    );
    const confirmed = new Map<string, number>();
    for (const r of confirmedRows) {
      const c = r.paid_currency ?? sub.currency;
      confirmed.set(c, (confirmed.get(c) ?? 0) + Number(r.paid_amount ?? 0));
    }

    const daysSinceStart = Math.max(diffDays(sub.startedAt, today), 0);
    const activeMonths = Math.max(activeDays / 30, 1);
    // 앞날의 가격은 아직 지금 가격이 아니다
    const currentPeriod = periods.filter((p) => p.effectiveDate <= today).pop() ?? periods[0];

    return {
      subscriptionId: id,
      currency: sub.currency,
      totalPaid: roundMoney(totalSub, sub.currency),
      currentPricePaid: currentPeriod?.periodTotal ?? 0,
      priceChangeCount: Math.max(prices.length - 1, 0),
      averageMonthly: roundMoney(totalSub / activeMonths, sub.currency),
      daysSinceStart,
      activeDays,
      periods,
      expectedCount: occ.length,
      mixedCurrencies: byCurrency.size > 1,
      expectedByCurrency: [...byCurrency].map(([currency, amount]) => ({ currency, amount: roundMoney(amount, currency) })),
      confirmedCount: confirmedRows.length,
      confirmedByCurrency: [...confirmed].map(([currency, amount]) => ({ currency, amount: roundMoney(amount, currency) })),
    };
  }

  // ── 요약 통계 ────────────────────────────────────────────────
  //
  // 월 합계는 원통화별로 더한 뒤, 표시 통화로 최신 환율 환산해서 합친다 (예전: 통화 상관없이 KRW 로 그냥 더함).
  // 환산하지 못한 통화는 합계에 넣지 않고 unconverted 에 따로 둔다.

  async getSummary(userId: string, opts: { currency?: string; rates?: RatesLike } = {}): Promise<SubscriptionSummary> {
    const target = (opts.currency ?? 'KRW').toUpperCase();
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_services WHERE user_id = $1`,
      [userId],
    );

    const subs = rows.map((r) => this.mapRow(r));
    const active = subs.filter((s) => s.isActive);
    const inactive = subs.filter((s) => !s.isActive);

    const monthlyBy = new Map<string, number>();
    for (const s of active) {
      const monthly = s.billingCycle === 'monthly' ? s.currentAmount : s.currentAmount / 12;
      monthlyBy.set(s.currency, (monthlyBy.get(s.currency) ?? 0) + monthly);
    }

    let totalMonthly = 0;
    const byCurrency: SubscriptionSummary['byCurrency'] = [];
    const unconverted: SubscriptionSummary['unconverted'] = [];
    for (const [currency, monthly] of monthlyBy) {
      if (currency === target) {
        totalMonthly += monthly;
        byCurrency.push({ currency, monthly, converted: monthly, rate: 1, rateDate: null, source: 'same' });
        continue;
      }
      try {
        if (!opts.rates) throw new Error('환율 서비스 없음');
        const c = await opts.rates.convert(monthly, currency, target, null);
        totalMonthly += c.amount;
        byCurrency.push({ currency, monthly, converted: c.amount, rate: c.quote.rate, rateDate: c.quote.rateDate, source: c.quote.source });
      } catch {
        unconverted.push({ currency, monthly });
        byCurrency.push({ currency, monthly, converted: null, rate: null, rateDate: null, source: null });
      }
    }

    // 가장 가까운 결제일
    const sorted = [...active].sort((a, b) => (a.nextPaymentDate < b.nextPaymentDate ? -1 : a.nextPaymentDate > b.nextPaymentDate ? 1 : 0));
    const nextDate = sorted[0]?.nextPaymentDate ?? null;
    const nextServices = nextDate ? sorted.filter((s) => s.nextPaymentDate === nextDate).map((s) => s.serviceName) : [];

    return {
      currency: target,
      totalMonthly: roundMoney(totalMonthly, target),
      totalYearly: roundMoney(totalMonthly * 12, target),
      byCurrency,
      unconverted,
      activeCount: active.length,
      inactiveCount: inactive.length,
      nextPaymentDate: nextDate,
      nextPaymentServices: nextServices,
    };
  }

  // ── 결제 예정 알림용: 사용자 시간대의 오늘부터 days일 뒤까지 결제일인 켜진 구독 ──
  // (날짜는 문자열 YYYY-MM-DD 비교 — PostgreSQL DATE·SQLite TEXT 둘 다 같은 순서)
  // 사람마다 "오늘"이 다르므로 하루씩 넓게 가져온 뒤 사람별로 거른다.
  // dueAmount·dueCurrency 는 그 결제일에 적용되는 가격 (그 사이에 가격이 바뀌기로 되어 있으면 지금 금액과 다르다)
  async findUpcoming(
    days: number,
    from = new Date(),
  ): Promise<Array<Subscription & { daysLeft: number; userToday: string; dueAmount: number; dueCurrency: string }>> {
    const serverToday = todayIn(null, from);
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_services
       WHERE next_payment_date >= $1 AND next_payment_date <= $2 AND is_active = $3
       ORDER BY next_payment_date, service_name`,
      [addDays(serverToday, -2), addDays(serverToday, days + 2), true],
    );
    const out: Awaited<ReturnType<SubscriptionService['findUpcoming']>> = [];
    const tzCache = new Map<string, string | null>();
    for (const r of rows) {
      const sub = this.mapRow(r);
      if (!tzCache.has(sub.userId)) tzCache.set(sub.userId, this.tzOf ? await this.tzOf(sub.userId).catch(() => null) : null);
      const userToday = todayIn(tzCache.get(sub.userId), from);
      const daysLeft = diffDays(userToday, sub.nextPaymentDate);
      if (daysLeft < 0 || daysLeft > days) continue;
      const input = await this.scheduleInput(sub);
      // 그 전에 해지하기로 적어 둔 구독은 결제가 없다
      if (!activeWindows(input).some((w) => sub.nextPaymentDate >= w.from && (w.to === null || sub.nextPaymentDate < w.to))) continue;
      const due = priceOn(sub.nextPaymentDate, input);
      out.push({ ...sub, daysLeft, userToday, dueAmount: due.amount, dueCurrency: due.currency });
    }
    return out;
  }

  // ── 다음 결제일 갱신 (Scheduler용) ────────────────────────────
  //
  // 예정일이 청구 시간대의 오늘보다 앞이면 다음 예정일로 옮긴다. **지출을 만들지 않는다** (결제 예정과 실제 지출 분리 —
  // 실제 결제는 사용자가 "결제됨"을 누르거나 가계부 CSV 로 맞출 때만).
  async advanceOverdue(now = new Date()): Promise<number> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_services WHERE is_active = $1 AND next_payment_date < $2`,
      // 시간대가 서버보다 하루 앞선 사용자를 위해 하루 넓게 가져온 뒤 사람별로 판단
      [true, addDays(todayIn(null, now), 2)],
    );
    let moved = 0;
    for (const r of rows) {
      const sub = this.mapRow(r);
      const today = todayIn(await this.billingZone(sub), now);
      if (sub.nextPaymentDate >= today) continue;
      const next = dueDatesBetween(sub, today, addDays(today, 400))[0];
      if (!next || next === sub.nextPaymentDate) continue;
      await this.db.query(
        `UPDATE subscription_services SET next_payment_date = $1, updated_at = $2 WHERE id = $3`,
        [next, new Date().toISOString(), sub.id],
      );
      moved += 1;
    }
    return moved;
  }

  /**
   * 미리 적어 둔 앞날의 가격·해지·재개가 그날(청구 시간대)이 되면 구독에 반영한다 (Scheduler용).
   * 적용일보다 먼저 적은 기록만 본다 — 그날이나 뒤늦게 적은 것은 적을 때 이미 반영했다.
   */
  async applyArrived(now = new Date()): Promise<number> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_price_history WHERE event_type <> $1 AND effective_date < $2`,
      // 시간대가 서버보다 하루 앞선 사용자를 위해 하루 넓게 가져온 뒤 구독마다 판단
      ['memo', addDays(todayIn(null, now), 2)],
    );
    const ahead = rows.map((r) => this.mapHistoryRow(r)).filter((h) => new Date(h.createdAt) < new Date(`${addDays(h.effectiveDate, 1)}T00:00:00Z`));
    let changed = 0;
    for (const id of new Set(ahead.map((h) => h.subscriptionId))) {
      const [row] = await this.db.query<Record<string, unknown>>('SELECT * FROM subscription_services WHERE id = $1', [id]);
      if (!row) continue;
      const sub = this.mapRow(row);
      const zone = await this.billingZone(sub);
      const today = todayIn(zone, now);
      const recordedAhead = (h: HistoryEvent) => h.effectiveDate <= today && todayIn(zone, new Date(h.createdAt)) < h.effectiveDate;
      const price = priceNow(await this.getHistory(id), today);
      if (price && recordedAhead(price) && (price.amount !== sub.currentAmount || price.currency !== sub.currency)) {
        await this.setCurrentPrice(id, price);
        changed += 1;
      }
      const last = await this.statusNow(id, today);
      if (last?.event && recordedAhead(last.event) && (await this.setActive(sub, last, today))) changed += 1;
    }
    return changed;
  }

  /** @deprecated 단계 14부터 쓰지 않음 (advanceOverdue). 예전 호출용으로 남김 */
  async findDueToday(): Promise<Subscription[]> {
    const today = todayIn(null);
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_services
       WHERE next_payment_date = $1 AND is_active = $2`,
      [today, true],
    );
    return rows.map((r) => this.mapRow(r));
  }

  /** 결제일 하나 앞으로 (예전 동작, 시험용) */
  async advanceNextPaymentDate(id: string): Promise<void> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT billing_day, billing_cycle, next_payment_date FROM subscription_services WHERE id = $1`,
      [id],
    );
    if (!rows.length) return;

    const { billing_day, billing_cycle, next_payment_date } = rows[0] as {
      billing_day: number;
      billing_cycle: BillingCycle;
      next_payment_date: unknown;
    };

    // PostgreSQL은 DATE를 Date 객체로, SQLite는 문자열로 돌려준다 → 문자열로 맞춘 뒤 계산
    const current = parseDateField(next_payment_date);
    const next = calcNextPaymentDate({ billingDay: Number(billing_day), billingCycle: billing_cycle, startedAt: current }, current);
    await this.db.query(
      `UPDATE subscription_services SET next_payment_date = $1, updated_at = NOW() WHERE id = $2`,
      [next, id],
    );
  }

  // ── 상태 이력 ─────────────────────────────────────────────────

  private async recordStatusChange(
    subscriptionId: string,
    status: SubscriptionStatus,
    changedAt: string,
    reason?: string,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO subscription_status_history
         (subscription_id, status, changed_at, reason)
       VALUES ($1,$2,$3,$4)`,
      [subscriptionId, status, changedAt, reason ?? null],
    );
  }

  async getStatusHistory(subscriptionId: string): Promise<StatusHistoryEntry[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM subscription_status_history
       WHERE subscription_id = $1
       ORDER BY changed_at ASC, created_at ASC`,
      [subscriptionId],
    );
    return rows.map((r) => this.mapStatusHistoryRow(r));
  }

  // ── 행 매핑 ──────────────────────────────────────────────────

  private mapRow(r: Record<string, unknown>): Subscription {
    return {
      id: r['id'] as string,
      userId: r['user_id'] as string,
      serviceName: r['service_name'] as string,
      currentAmount: Number(r['current_amount']),
      currency: r['currency'] as SubscriptionCurrency,
      billingCycle: r['billing_cycle'] as BillingCycle,
      billingDay: Number(r['billing_day']),
      startedAt: parseDateField(r['started_at']),
      nextPaymentDate: parseDateField(r['next_payment_date']),
      billingTimezone: (r['billing_timezone'] as string | null | undefined) ?? null,
      isActive: Boolean(r['is_active']),
      cancelledAt: r['cancelled_at'] ? parseDateField(r['cancelled_at']) : null,
      category: (r['category'] as string) ?? null,
      description: (r['description'] as string) ?? null,
      url: (r['url'] as string) ?? null,
      tags: (() => {
        try { return JSON.parse(r['tags'] as string) as string[]; } catch { return []; }
      })(),
      totalPaid: Number(r['total_paid']),
      createdAt: r['created_at'] as string,
      updatedAt: r['updated_at'] as string,
    };
  }

  private mapNoteRow(r: Record<string, unknown>): SubscriptionNote {
    return {
      id: r['id'] as string,
      subscriptionId: r['subscription_id'] as string,
      content: r['content'] as string,
      createdAt: r['created_at'] as string,
    };
  }

  private mapStatusHistoryRow(r: Record<string, unknown>): StatusHistoryEntry {
    return {
      id: r['id'] as string,
      subscriptionId: r['subscription_id'] as string,
      status: r['status'] as SubscriptionStatus,
      changedAt: parseDateField(r['changed_at']),
      reason: (r['reason'] as string) ?? null,
      createdAt: r['created_at'] as string,
    };
  }

  private mapHistoryRow(r: Record<string, unknown>): HistoryEvent {
    const eventType = ((r['event_type'] as string) ?? 'price_change') as HistoryEventType;
    const isAmountEvent = eventType === 'price_change' || eventType === 'plan_change';
    return {
      id: r['id'] as string,
      subscriptionId: r['subscription_id'] as string,
      eventType,
      effectiveDate: parseDateField(r['effective_date']),
      amount: isAmountEvent ? Number(r['amount']) : null,
      currency: isAmountEvent ? (r['currency'] as SubscriptionCurrency) : null,
      reason: (r['reason'] as string) ?? null,
      note: (r['note'] as string) ?? null,
      createdAt: r['created_at'] as string,
    };
  }
}
