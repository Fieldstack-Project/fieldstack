import { useEffect, useMemo, useState } from "react";

import { Alert, Button, FormField, Icon, Input, Modal, Select, Spinner } from "@fieldstack/controls";
import { translatedLabels } from "../../../apps/web/src/i18n/moduleT";
import { apiCall } from "../../../apps/web/src/lib/apiFetch";
import {
  amountStep,
  currentMonthString,
  effectiveCurrency,
  formatDate,
  formatMoney,
  formatNumber,
  todayString,
} from "../../../apps/web/src/lib/displayPrefs";

import { t } from "./i18n";

// ── 결제 (단계 14): 예정과 실제 지출을 나눈다 ──────────────────────────
// 예정일이 되어도 가계부에 지출이 생기지 않는다. 사용자가 "결제됨"을 누르거나 가계부 CSV 가져오기에서
// 맞춘 결제만 확정되고, 같은 결제(구독·예정일)는 몇 번 눌러도 한 건이다.

export type OccurrenceStatus = "upcoming" | "due" | "paid" | "skipped";

export interface PaymentOccurrence {
  sourceKey: string;
  subscriptionId: string;
  serviceName: string;
  dueDate: string;
  billingTimezone: string;
  expectedAmount: number;
  expectedCurrency: string;
  status: OccurrenceStatus;
  paymentId: string | null;
  paidDate: string | null;
  paidAmount: number | null;
  paidCurrency: string | null;
  /** 실제 청구된 금액 (해외 결제 — 카드사 환율·수수료 포함) */
  settledAmount: number | null;
  settledCurrency: string | null;
  ledgerMode: "create" | "link" | "none" | null;
  ledgerEntryId: string | null;
  confirmedVia: "manual" | "csv" | null;
}

interface MoneyTotal {
  currency: string;
  total: number;
  byCurrency: { currency: string; amount: number; converted: number | null; rate: number | null; rateDate: string | null }[];
  unconverted: { currency: string; amount: number }[];
  /** 실제 청구 금액을 그대로 쓴 건수 (결제됨 합계) */
  settledCount?: number;
}

interface CalendarData {
  month: string;
  from: string;
  to: string;
  today: string;
  occurrences: PaymentOccurrence[];
  totals: { expected: MoneyTotal; paid: MoneyTotal; counts: Record<OccurrenceStatus, number> };
}

interface LedgerCandidate {
  entryId: string;
  date: string;
  amount: number;
  currency: string;
  description: string;
  sourceKey: string | null;
}

interface ConfirmResult {
  occurrence: PaymentOccurrence;
  alreadyPaid: boolean;
  ledger: { status: "created" | "linked" | "existing" | "not-recorded" | "none"; entryId: string | null };
}

export const STATUS_LABELS: Record<OccurrenceStatus, string> = translatedLabels(t, "pay.status", ["upcoming", "due", "paid", "skipped"]);

const CURRENCY_OPTIONS = ["KRW", "USD", "EUR", "JPY", "GBP"].map((c) => ({ value: c, label: c }));
const weekdays = (): string[] => t("pay.weekdays").split(",");

function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function ledgerMessage(r: ConfirmResult): string {
  const head = r.alreadyPaid ? t("pay.ledger.alreadyPaid") : t("pay.ledger.recorded");
  switch (r.ledger.status) {
    case "created":
      return `${head} ${t("pay.ledger.created")}`;
    case "linked":
      return `${head} ${t("pay.ledger.linked")}`;
    case "existing":
      return `${head} ${t("pay.ledger.existing")}`;
    case "not-recorded":
      return `${head} ${t("pay.ledger.notRecorded")}`;
    default:
      return `${head} ${t("pay.ledger.none")}`;
  }
}

/** 환산 합계 한 줄 + 환율 기준 */
export function TotalLine({ label, total }: { label: string; total: MoneyTotal }) {
  const foreign = total.byCurrency.filter((b) => b.currency !== total.currency && b.converted !== null);
  return (
    <div className="pay-total">
      <div className="pay-total-label">{label}</div>
      <div className="pay-total-value">{formatMoney(total.total, total.currency)}</div>
      {foreign.map((b) => (
        <div key={b.currency} className="pay-total-note">
          {formatMoney(b.amount, b.currency)} <Icon name="arrow-right" size="sm" /> {formatMoney(b.converted ?? 0, total.currency)}
          {b.rate !== null && b.rateDate && ` ${t("pay.rateNote", { from: b.currency, rate: formatNumber(Math.round(b.rate * 100) / 100), to: total.currency, date: b.rateDate })}`}
        </div>
      ))}
      {(total.settledCount ?? 0) > 0 && (
        <div className="pay-total-note">{t("pay.settledNote", { count: total.settledCount })}</div>
      )}
      {total.unconverted.map((u) => (
        <div key={u.currency} className="pay-total-note pay-warn">
          {t("pay.unconverted", { amount: formatMoney(u.amount, u.currency) })}
        </div>
      ))}
    </div>
  );
}

// ── 확인 필요 목록 ────────────────────────────────────────────────

export function PendingPayments({ items, onOpen }: { items: PaymentOccurrence[]; onOpen: (o: PaymentOccurrence) => void }) {
  if (items.length === 0) return null;
  return (
    <div className="pay-pending">
      <div className="pay-pending-head">
        <strong>{t("pay.pendingTitle", { count: items.length })}</strong>
        <span className="pay-muted">{t("pay.pendingHelp")}</span>
      </div>
      <ul className="pay-list">
        {items.map((o) => (
          <li key={o.sourceKey} className="pay-item">
            <span className="pay-item-name">{o.serviceName}</span>
            <span className="pay-item-date">{formatDate(o.dueDate)}</span>
            <span className="pay-item-amount">{formatMoney(o.expectedAmount, o.expectedCurrency)}</span>
            <Button size="sm" variant="primary" onClick={() => onOpen(o)}>{t("pay.check")}</Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ── 결제 캘린더 ──────────────────────────────────────────────────

export function PaymentCalendar({ refreshKey, onOpen }: { refreshKey: number; onOpen: (o: PaymentOccurrence) => void }) {
  const [month, setMonth] = useState(currentMonthString());
  const [data, setData] = useState<CalendarData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const currency = effectiveCurrency();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiCall<CalendarData>(`/api/subscription/calendar?month=${month}&currency=${currency}`)
      .then((d) => { if (!cancelled) setData(d ?? null); })
      .catch(() => { if (!cancelled) setError(t("pay.loadFailed")); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [month, currency, refreshKey]);

  const today = todayString();
  const byDay = useMemo(() => {
    const m = new Map<string, PaymentOccurrence[]>();
    for (const o of data?.occurrences ?? []) m.set(o.dueDate, [...(m.get(o.dueDate) ?? []), o]);
    return m;
  }, [data]);

  const cells = useMemo(() => {
    const [y, m] = month.split("-").map(Number);
    const first = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, 1));
    const days = new Date(Date.UTC(y ?? 1970, m ?? 1, 0)).getUTCDate();
    const out: (string | null)[] = Array.from({ length: first.getUTCDay() }, () => null);
    for (let d = 1; d <= days; d++) out.push(`${month}-${String(d).padStart(2, "0")}`);
    while (out.length % 7 !== 0) out.push(null);
    return out;
  }, [month]);

  const selectedList = day ? byDay.get(day) ?? [] : data?.occurrences ?? [];

  return (
    <div className="pay-calendar">
      <div className="pay-cal-nav">
        <Button size="sm" variant="ghost" onClick={() => { setMonth(addMonths(month, -1)); setDay(null); }} aria-label={t("pay.prevMonth")}><Icon name="chevron-left" /></Button>
        <strong className="pay-cal-title">{t("pay.monthTitle", { year: month.slice(0, 4), month: Number(month.slice(5, 7)) })}</strong>
        <Button size="sm" variant="ghost" onClick={() => { setMonth(addMonths(month, 1)); setDay(null); }} aria-label={t("pay.nextMonth")}><Icon name="chevron-right" /></Button>
        {month !== currentMonthString() && (
          <Button size="sm" variant="ghost" onClick={() => { setMonth(currentMonthString()); setDay(null); }}>{t("pay.thisMonth")}</Button>
        )}
        {loading && <Spinner size="sm" />}
      </div>
      {error && <Alert variant="error">{error}</Alert>}

      {data && (
        <div className="pay-totals">
          <TotalLine label={t("pay.expectedTotal")} total={data.totals.expected} />
          <TotalLine label={t("pay.paidTotal")} total={data.totals.paid} />
          <div className="pay-total">
            <div className="pay-total-label">{t("pay.statusLabel")}</div>
            <div className="pay-counts">
              {(Object.keys(STATUS_LABELS) as OccurrenceStatus[]).map((s) => (
                <span key={s} className={`pay-chip st-${s}`}>{STATUS_LABELS[s]} {data.totals.counts[s] ?? 0}</span>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="pay-grid" role="grid" aria-label={t("tabs.calendar")}>
        {weekdays().map((w) => <div key={w} className="pay-wd">{w}</div>)}
        {cells.map((d, i) => {
          if (!d) return <div key={`e${i}`} className="pay-cell empty" />;
          const list = byDay.get(d) ?? [];
          const cls = ["pay-cell", d === today ? "today" : "", d === day ? "selected" : "", list.length ? "has" : ""].join(" ");
          return (
            <button key={d} type="button" className={cls} onClick={() => setDay(d === day ? null : d)} aria-label={t("pay.dayLabel", { date: d, count: list.length })}>
              <span className="pay-cell-day">{Number(d.slice(8))}</span>
              {list.slice(0, 3).map((o) => (
                <span key={o.sourceKey} className={`pay-cell-item st-${o.status}`} title={`${o.serviceName} · ${STATUS_LABELS[o.status]}`}>
                  <span className="pay-dot" />
                  <span className="pay-cell-name">{o.serviceName}</span>
                </span>
              ))}
              {list.length > 3 && <span className="pay-cell-more">+{list.length - 3}</span>}
            </button>
          );
        })}
      </div>

      <div className="pay-day-list">
        <div className="pay-day-head">{day ? t("pay.dayHead", { date: formatDate(day) }) : t("pay.monthAll")}</div>
        {selectedList.length === 0 ? (
          <div className="pay-muted">{t("pay.none")}</div>
        ) : (
          <ul className="pay-list">
            {selectedList.map((o) => (
              <li key={o.sourceKey} className="pay-item">
                <span className={`pay-chip st-${o.status}`}>{STATUS_LABELS[o.status]}</span>
                <span className="pay-item-name">{o.serviceName}</span>
                <span className="pay-item-date">{formatDate(o.dueDate)}</span>
                <span className="pay-item-amount">
                  {o.status === "paid" && o.paidAmount !== null
                    ? formatMoney(o.paidAmount, o.paidCurrency ?? o.expectedCurrency)
                    : formatMoney(o.expectedAmount, o.expectedCurrency)}
                  {o.status === "paid" && o.settledAmount !== null && o.settledCurrency && (
                    <span className="pay-settled"> · {t("pay.settled", { amount: formatMoney(o.settledAmount, o.settledCurrency) })}</span>
                  )}
                  {o.status === "paid" && o.confirmedVia === "csv" && <span className="pay-muted"> · {t("pay.matchedCsv")}</span>}
                </span>
                <Button size="sm" variant="ghost" onClick={() => onOpen(o)}>
                  {o.status === "paid" || o.status === "skipped" ? t("pay.view") : t("pay.markPaidEllipsis")}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="pay-muted pay-footnote">
          {t("pay.footnote")}
        </div>
      </div>
    </div>
  );
}

// ── 결제 확인 창 ─────────────────────────────────────────────────

export function ConfirmPaymentModal({
  occurrence,
  onClose,
  onDone,
}: {
  occurrence: PaymentOccurrence | null;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [paidDate, setPaidDate] = useState("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("KRW");
  const [settled, setSettled] = useState("");
  const displayCurrency = effectiveCurrency();
  const [mode, setMode] = useState<"create" | "link" | "none">("create");
  const [entryId, setEntryId] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<LedgerCandidate[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!occurrence) return;
    const today = todayString();
    setPaidDate(occurrence.paidDate ?? (occurrence.dueDate > today ? today : occurrence.dueDate));
    setAmount(String(occurrence.paidAmount ?? occurrence.expectedAmount));
    setCurrency(occurrence.paidCurrency ?? occurrence.expectedCurrency);
    setSettled(occurrence.settledAmount != null ? String(occurrence.settledAmount) : "");
    setMode("create");
    setEntryId(null);
    setCandidates(null);
    setError(null);
  }, [occurrence]);

  // 기존 거래 후보: 같은 통화·비슷한 금액·가까운 날짜의 지출 (가계부가 알려 줌)
  useEffect(() => {
    if (!occurrence || mode !== "link") return;
    let cancelled = false;
    const q = new URLSearchParams({ dueDate: occurrence.dueDate, amount, currency, date: paidDate });
    apiCall<LedgerCandidate[]>(`/api/subscription/services/${occurrence.subscriptionId}/payments/candidates?${q.toString()}`)
      .then((list) => {
        if (cancelled) return;
        setCandidates(list ?? []);
        const free = (list ?? []).filter((c) => !c.sourceKey);
        setEntryId((prev) => prev ?? (free.length === 1 ? free[0]!.entryId : null));
      })
      .catch(() => { if (!cancelled) setCandidates([]); });
    return () => { cancelled = true; };
  }, [occurrence, mode, amount, currency, paidDate]);

  if (!occurrence) return null;
  const done = occurrence.status === "paid" || occurrence.status === "skipped";

  async function post<T>(path: string, body: unknown): Promise<{ ok: boolean; data: T | null }> {
    setBusy(true);
    setError(null);
    try {
      const data = await apiCall<T>(`/api/subscription/services/${occurrence!.subscriptionId}/payments/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return { ok: true, data: data ?? null };
    } catch (err) {
      setError(err instanceof Error ? err.message : t("pay.saveFailed"));
      return { ok: false, data: null };
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) { setError(t("pay.checkAmount")); return; }
    if (mode === "link" && !entryId) { setError(t("pay.pickEntry")); return; }
    // 실제 청구 금액: 결제 통화가 표시 통화와 다를 때만 (같으면 칸이 없음)
    const foreign = currency !== displayCurrency;
    const st = settled.trim() === "" ? null : Number(settled);
    if (foreign && st !== null && (!Number.isFinite(st) || st <= 0)) { setError(t("pay.checkSettled")); return; }
    const r = await post<ConfirmResult>("confirm", {
      dueDate: occurrence!.dueDate, paidDate, amount: n, currency, ledger: mode, ...(mode === "link" ? { entryId } : {}),
      ...(foreign && st !== null ? { settledAmount: st, settledCurrency: displayCurrency } : {}),
    });
    if (r.ok && r.data) onDone(ledgerMessage(r.data));
  }

  async function skip() {
    const r = await post<PaymentOccurrence>("skip", { dueDate: occurrence!.dueDate });
    if (r.ok) onDone(t("pay.skippedMsg", { name: occurrence!.serviceName, date: occurrence!.dueDate }));
  }

  async function undo() {
    const r = await post<PaymentOccurrence | null>("undo", { dueDate: occurrence!.dueDate });
    if (!r.ok) return;
    onDone(
      occurrence!.ledgerEntryId
        ? `${t("pay.undone")} ${t("pay.undoneKeptEntry")}`
        : t("pay.undone"),
    );
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={t("pay.modalTitle", { name: occurrence.serviceName, date: formatDate(occurrence.dueDate) })}
      size="sm"
      footer={
        done ? (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>{t("close")}</Button>
            <Button variant="ghost" onClick={() => void undo()} disabled={busy}>{busy ? <Spinner size="sm" /> : t("pay.undo")}</Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={() => void skip()} disabled={busy}>{t("pay.skip")}</Button>
            <Button variant="primary" onClick={() => void confirm()} disabled={busy}>{busy ? <Spinner size="sm" /> : t("pay.markPaid")}</Button>
          </>
        )
      }
    >
      <div className="sub-form">
        {error && <Alert variant="error">{error}</Alert>}
        <div className="pay-muted">
          {t("pay.expectedLine", { amount: formatMoney(occurrence.expectedAmount, occurrence.expectedCurrency), tz: occurrence.billingTimezone })}
        </div>
        {done ? (
          <div className="pay-done">
            <span className={`pay-chip st-${occurrence.status}`}>{STATUS_LABELS[occurrence.status]}</span>
            {occurrence.status === "paid" && (
              <>
                <div>
                  {t("pay.paidOn", { date: formatDate(occurrence.paidDate) })} · {formatMoney(occurrence.paidAmount ?? occurrence.expectedAmount, occurrence.paidCurrency ?? occurrence.expectedCurrency)}
                  {occurrence.settledAmount !== null && occurrence.settledCurrency && (
                    <> · {t("pay.settled", { amount: formatMoney(occurrence.settledAmount, occurrence.settledCurrency) })}</>
                  )}
                </div>
                <div className="pay-muted">
                  {occurrence.confirmedVia === "csv" ? t("pay.viaCsv") : t("pay.viaManual")} ·{" "}
                  {occurrence.ledgerEntryId ? t("pay.linkedEntry") : t("pay.noEntry")}
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            <div className="sub-form-row">
              <FormField label={t("pay.paidDate")}>
                <Input type="date" value={paidDate} onChange={(e) => setPaidDate(e.target.value)} />
              </FormField>
              <FormField label={t("form.amount")}>
                <Input type="number" min={0} step={amountStep(currency)} value={amount} onChange={(e) => setAmount(e.target.value)} />
              </FormField>
              <FormField label={t("form.currency")}>
                <Select options={CURRENCY_OPTIONS} value={currency} onChange={(e) => setCurrency(e.target.value)} />
              </FormField>
            </div>
            {currency !== displayCurrency && (
              <FormField
                label={t("pay.settledLabel", { currency: displayCurrency })}
                helpText={t("pay.settledHelp")}
              >
                <Input
                  type="number"
                  min={0}
                  step={amountStep(displayCurrency)}
                  placeholder={t("pay.settledPlaceholder")}
                  value={settled}
                  onChange={(e) => setSettled(e.target.value)}
                />
              </FormField>
            )}
            <fieldset className="pay-modes">
              <legend>{t("pay.ledgerLegend")}</legend>
              <label><input type="radio" name="pay-mode" checked={mode === "create"} onChange={() => setMode("create")} /> {t("pay.modeCreate")}</label>
              <label><input type="radio" name="pay-mode" checked={mode === "link"} onChange={() => setMode("link")} /> {t("pay.modeLink")}</label>
              <label><input type="radio" name="pay-mode" checked={mode === "none"} onChange={() => setMode("none")} /> {t("pay.modeNone")}</label>
            </fieldset>
            {mode === "link" && (
              <div className="pay-candidates">
                {candidates === null ? (
                  <Spinner size="sm" />
                ) : candidates.length === 0 ? (
                  <div className="pay-muted">{t("pay.noCandidates")}</div>
                ) : (
                  candidates.map((c) => (
                    <label key={c.entryId} className={`pay-candidate${c.sourceKey ? " taken" : ""}`}>
                      <input
                        type="radio"
                        name="pay-entry"
                        disabled={!!c.sourceKey}
                        checked={entryId === c.entryId}
                        onChange={() => setEntryId(c.entryId)}
                      />
                      <span>{formatDate(c.date)}</span>
                      <span>{formatMoney(c.amount, c.currency)}</span>
                      <span className="pay-candidate-desc">{c.description || "—"}</span>
                      {c.sourceKey && <span className="pay-muted">{t("pay.takenByOther")}</span>}
                    </label>
                  ))
                )}
                <div className="pay-muted">{t("pay.ambiguousHelp")}</div>
              </div>
            )}
            <div className="pay-muted">{t("pay.idempotentHelp")}</div>
          </>
        )}
      </div>
    </Modal>
  );
}
