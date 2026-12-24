import { useEffect, useMemo, useState } from "react";

import { Alert, Button, FormField, Input, Modal, Select, Spinner } from "@fieldstack/controls";
import { apiCall } from "../../../apps/web/src/lib/apiFetch";
import {
  currentMonthString,
  effectiveCurrency,
  formatDate,
  formatMoney,
  formatNumber,
  todayString,
} from "../../../apps/web/src/lib/displayPrefs";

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

export const STATUS_LABELS: Record<OccurrenceStatus, string> = {
  upcoming: "예정",
  due: "확인 필요",
  paid: "결제됨",
  skipped: "건너뜀",
};

const CURRENCY_OPTIONS = ["KRW", "USD", "EUR", "JPY", "GBP"].map((c) => ({ value: c, label: c }));
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function ledgerMessage(r: ConfirmResult): string {
  const head = r.alreadyPaid ? "이미 결제됨으로 기록된 결제입니다. " : "결제됨으로 기록했습니다. ";
  switch (r.ledger.status) {
    case "created":
      return head + "가계부에 지출 1건을 만들었습니다.";
    case "linked":
      return head + "가계부의 기존 거래에 연결했습니다 (새로 만들지 않음).";
    case "existing":
      return head + "가계부에 이미 있는 거래를 그대로 씁니다 (새로 만들지 않음).";
    case "not-recorded":
      return head + "가계부가 꺼져 있어 지출은 아직 기록하지 못했습니다. 가계부가 켜지면 자동으로 한 번 기록됩니다.";
    default:
      return head + "가계부에는 기록하지 않았습니다.";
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
          {formatMoney(b.amount, b.currency)} → {formatMoney(b.converted ?? 0, total.currency)}
          {b.rate !== null && b.rateDate && ` (1 ${b.currency} = ${formatNumber(Math.round(b.rate * 100) / 100)} ${total.currency}, ${b.rateDate} 기준)`}
        </div>
      ))}
      {(total.settledCount ?? 0) > 0 && (
        <div className="pay-total-note">실제 청구 금액 {total.settledCount}건은 기준 환율 대신 그 금액으로 더함</div>
      )}
      {total.unconverted.map((u) => (
        <div key={u.currency} className="pay-total-note pay-warn">
          {formatMoney(u.amount, u.currency)} — 환율을 받지 못해 합계에 넣지 않음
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
        <strong>결제 확인 필요 {items.length}건</strong>
        <span className="pay-muted">예정일이 지났습니다. 실제로 결제됐으면 "결제됨"을 눌러야 가계부에 들어갑니다.</span>
      </div>
      <ul className="pay-list">
        {items.map((o) => (
          <li key={o.sourceKey} className="pay-item">
            <span className="pay-item-name">{o.serviceName}</span>
            <span className="pay-item-date">{formatDate(o.dueDate)}</span>
            <span className="pay-item-amount">{formatMoney(o.expectedAmount, o.expectedCurrency)}</span>
            <Button size="sm" variant="primary" onClick={() => onOpen(o)}>확인</Button>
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
      .catch(() => { if (!cancelled) setError("결제 캘린더를 불러오지 못했습니다."); })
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
        <Button size="sm" variant="ghost" onClick={() => { setMonth(addMonths(month, -1)); setDay(null); }} aria-label="이전 달">‹</Button>
        <strong className="pay-cal-title">{month.replace("-", "년 ")}월</strong>
        <Button size="sm" variant="ghost" onClick={() => { setMonth(addMonths(month, 1)); setDay(null); }} aria-label="다음 달">›</Button>
        {month !== currentMonthString() && (
          <Button size="sm" variant="ghost" onClick={() => { setMonth(currentMonthString()); setDay(null); }}>이번 달</Button>
        )}
        {loading && <Spinner size="sm" />}
      </div>
      {error && <Alert variant="error">{error}</Alert>}

      {data && (
        <div className="pay-totals">
          <TotalLine label="이번 달 예정 (건너뜀 제외)" total={data.totals.expected} />
          <TotalLine label="결제됨으로 확인" total={data.totals.paid} />
          <div className="pay-total">
            <div className="pay-total-label">상태</div>
            <div className="pay-counts">
              {(Object.keys(STATUS_LABELS) as OccurrenceStatus[]).map((s) => (
                <span key={s} className={`pay-chip st-${s}`}>{STATUS_LABELS[s]} {data.totals.counts[s] ?? 0}</span>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="pay-grid" role="grid" aria-label="결제 캘린더">
        {WEEKDAYS.map((w) => <div key={w} className="pay-wd">{w}</div>)}
        {cells.map((d, i) => {
          if (!d) return <div key={`e${i}`} className="pay-cell empty" />;
          const list = byDay.get(d) ?? [];
          const cls = ["pay-cell", d === today ? "today" : "", d === day ? "selected" : "", list.length ? "has" : ""].join(" ");
          return (
            <button key={d} type="button" className={cls} onClick={() => setDay(d === day ? null : d)} aria-label={`${d} 결제 ${list.length}건`}>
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
        <div className="pay-day-head">{day ? `${formatDate(day)} 결제` : "이번 달 결제 전체"}</div>
        {selectedList.length === 0 ? (
          <div className="pay-muted">결제가 없습니다.</div>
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
                    <span className="pay-settled"> · 실제 청구 {formatMoney(o.settledAmount, o.settledCurrency)}</span>
                  )}
                  {o.status === "paid" && o.confirmedVia === "csv" && <span className="pay-muted"> · CSV로 맞춤</span>}
                </span>
                <Button size="sm" variant="ghost" onClick={() => onOpen(o)}>
                  {o.status === "paid" || o.status === "skipped" ? "보기" : "결제됨…"}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="pay-muted pay-footnote">
          날짜는 결제 시간대 기준 달력 날짜입니다. 예정 금액은 예정일 환율(미래는 최신 환율), 결제됨은 실제 결제일 환율로 환산합니다. 해외 결제에 실제 청구 금액을 적었으면 그 금액을 씁니다.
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
      setError(err instanceof Error ? err.message : "저장하지 못했습니다.");
      return { ok: false, data: null };
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) { setError("금액을 확인해 주세요."); return; }
    if (mode === "link" && !entryId) { setError("연결할 가계부 거래를 골라 주세요."); return; }
    // 실제 청구 금액: 결제 통화가 표시 통화와 다를 때만 (같으면 칸이 없음)
    const foreign = currency !== displayCurrency;
    const st = settled.trim() === "" ? null : Number(settled);
    if (foreign && st !== null && (!Number.isFinite(st) || st <= 0)) { setError("실제 청구 금액을 확인해 주세요."); return; }
    const r = await post<ConfirmResult>("confirm", {
      dueDate: occurrence!.dueDate, paidDate, amount: n, currency, ledger: mode, ...(mode === "link" ? { entryId } : {}),
      ...(foreign && st !== null ? { settledAmount: st, settledCurrency: displayCurrency } : {}),
    });
    if (r.ok && r.data) onDone(ledgerMessage(r.data));
  }

  async function skip() {
    const r = await post<PaymentOccurrence>("skip", { dueDate: occurrence!.dueDate });
    if (r.ok) onDone(`${occurrence!.serviceName} ${occurrence!.dueDate} 결제를 "이번엔 결제 안 됨"으로 표시했습니다.`);
  }

  async function undo() {
    const r = await post<PaymentOccurrence | null>("undo", { dueDate: occurrence!.dueDate });
    if (!r.ok) return;
    onDone(
      occurrence!.ledgerEntryId
        ? "확인을 취소했습니다. 가계부 거래는 지우지 않았습니다 (필요하면 가계부에서 지워 주세요)."
        : "확인을 취소했습니다.",
    );
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`${occurrence.serviceName} · ${formatDate(occurrence.dueDate)} 결제`}
      size="sm"
      footer={
        done ? (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>닫기</Button>
            <Button variant="ghost" onClick={() => void undo()} disabled={busy}>{busy ? <Spinner size="sm" /> : "확인 취소"}</Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={() => void skip()} disabled={busy}>이번엔 결제 안 됨</Button>
            <Button variant="primary" onClick={() => void confirm()} disabled={busy}>{busy ? <Spinner size="sm" /> : "결제됨"}</Button>
          </>
        )
      }
    >
      <div className="sub-form">
        {error && <Alert variant="error">{error}</Alert>}
        <div className="pay-muted">
          예정 금액 {formatMoney(occurrence.expectedAmount, occurrence.expectedCurrency)} · 결제 시간대 {occurrence.billingTimezone}
        </div>
        {done ? (
          <div className="pay-done">
            <span className={`pay-chip st-${occurrence.status}`}>{STATUS_LABELS[occurrence.status]}</span>
            {occurrence.status === "paid" && (
              <>
                <div>
                  결제일 {formatDate(occurrence.paidDate)} · {formatMoney(occurrence.paidAmount ?? occurrence.expectedAmount, occurrence.paidCurrency ?? occurrence.expectedCurrency)}
                  {occurrence.settledAmount !== null && occurrence.settledCurrency && (
                    <> · 실제 청구 {formatMoney(occurrence.settledAmount, occurrence.settledCurrency)}</>
                  )}
                </div>
                <div className="pay-muted">
                  {occurrence.confirmedVia === "csv" ? "가계부 CSV 가져오기에서 맞춘 결제" : "직접 확인한 결제"} ·{" "}
                  {occurrence.ledgerEntryId ? "가계부 거래와 연결됨" : "가계부 거래 없음"}
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            <div className="sub-form-row">
              <FormField label="실제 결제일">
                <Input type="date" value={paidDate} onChange={(e) => setPaidDate(e.target.value)} />
              </FormField>
              <FormField label="금액">
                <Input type="number" min={0} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </FormField>
              <FormField label="통화">
                <Select options={CURRENCY_OPTIONS} value={currency} onChange={(e) => setCurrency(e.target.value)} />
              </FormField>
            </div>
            {currency !== displayCurrency && (
              <FormField
                label={`실제 청구된 금액 (${displayCurrency}, 선택)`}
                helpText="카드사 환율·해외 결제 수수료가 들어간 금액입니다. 적으면 합계에 기준 환율(ECB) 환산 대신 이 금액을 씁니다."
              >
                <Input
                  type="number"
                  min={0}
                  step={displayCurrency === "KRW" || displayCurrency === "JPY" ? "1" : "0.01"}
                  placeholder="카드 명세서에 찍힌 금액"
                  value={settled}
                  onChange={(e) => setSettled(e.target.value)}
                />
              </FormField>
            )}
            <fieldset className="pay-modes">
              <legend>가계부</legend>
              <label><input type="radio" name="pay-mode" checked={mode === "create"} onChange={() => setMode("create")} /> 새 지출로 기록 (한 건)</label>
              <label><input type="radio" name="pay-mode" checked={mode === "link"} onChange={() => setMode("link")} /> 이미 있는 거래에 연결 (예: 카드 내역을 먼저 넣었을 때)</label>
              <label><input type="radio" name="pay-mode" checked={mode === "none"} onChange={() => setMode("none")} /> 가계부에 기록하지 않음</label>
            </fieldset>
            {mode === "link" && (
              <div className="pay-candidates">
                {candidates === null ? (
                  <Spinner size="sm" />
                ) : candidates.length === 0 ? (
                  <div className="pay-muted">비슷한 거래가 없습니다 (±5일, 금액 10% 안).</div>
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
                      {c.sourceKey && <span className="pay-muted">다른 결제에 연결됨</span>}
                    </label>
                  ))
                )}
                <div className="pay-muted">금액·날짜가 같은 거래가 여럿이면 자동으로 고르지 않습니다. 맞는 것을 직접 골라 주세요.</div>
              </div>
            )}
            <div className="pay-muted">같은 결제는 여러 번 눌러도 한 건만 기록됩니다.</div>
          </>
        )}
      </div>
    </Modal>
  );
}
