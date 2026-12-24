import { useEffect, useState } from "react";
import "./subscription.css";

import {
  Alert,
  Button,
  EmptyState,
  FormField,
  Input,
  Modal,
  Select,
  Skeleton,
  Spinner,
  Textarea,
} from "@fieldstack/controls";
import { apiCall, apiFetch as apiFetchRaw } from "../../../apps/web/src/lib/apiFetch";
import { registerModuleLocale } from "../../../apps/web/src/i18n/registerModuleLocale";
import {
  effectiveCurrency,
  formatDate,
  formatMoney,
  formatNumber,
  todayString,
  useDisplayPrefs,
} from "../../../apps/web/src/lib/displayPrefs";

import { ConfirmPaymentModal, PaymentCalendar, PendingPayments, type PaymentOccurrence } from "./PaymentsPanel";
import koLocale from "./locales/ko.json";
import enLocale from "./locales/en.json";

registerModuleLocale("subscription", koLocale, enLocale);

// ── 타입 ──────────────────────────────────────────────────────────

type BillingCycle = "monthly" | "yearly";
type Currency = "KRW" | "USD" | "EUR" | "JPY" | "GBP";
type HistoryEventType = "price_change" | "cancelled" | "resumed" | "plan_change" | "memo";

interface Subscription {
  id: string;
  serviceName: string;
  currentAmount: number;
  currency: Currency;
  billingCycle: BillingCycle;
  billingDay: number;
  startedAt: string;
  nextPaymentDate: string;
  isActive: boolean;
  cancelledAt: string | null;
  category: string | null;
  description: string | null;
  url: string | null;
  tags: string[];
  /** 결제 시간대 (없으면 개인 설정 시간대) — 예정일 "오늘" 판단 기준 */
  billingTimezone: string | null;
  totalPaid: number;
  createdAt: string;
  updatedAt: string;
}

interface HistoryEvent {
  id: string;
  subscriptionId: string;
  eventType: HistoryEventType;
  effectiveDate: string;
  amount: number | null;
  currency: Currency | null;
  reason: string | null;
  note: string | null;
  createdAt: string;
}

interface Summary {
  /** 합계 통화 (표시 통화) — 다른 통화는 최신 환율로 환산해 더함 */
  currency: string;
  totalMonthly: number;
  totalYearly: number;
  byCurrency: { currency: string; monthly: number; converted: number | null; rate: number | null; rateDate: string | null }[];
  unconverted: { currency: string; monthly: number }[];
  activeCount: number;
  inactiveCount: number;
  nextPaymentDate: string | null;
  nextPaymentServices: string[];
}

interface SubscriptionNote {
  id: string;
  subscriptionId: string;
  content: string;
  createdAt: string;
}

interface CumulativeResult {
  currency: Currency;
  totalPaid: number;
  currentPricePaid: number;
  priceChangeCount: number;
  averageMonthly: number;
  daysSinceStart: number;
  activeDays?: number;
  expectedCount: number;
  mixedCurrencies: boolean;
  expectedByCurrency: { currency: string; amount: number }[];
  confirmedCount: number;
  confirmedByCurrency: { currency: string; amount: number }[];
}

interface ImportPreviewRow {
  serviceName: string;
  currentAmount: number;
  currency: string;
  billingCycle: string;
  billingDay: number;
  startedAt?: string;
  category?: string;
  url?: string;
}

interface ImportPreviewError {
  row: number;
  message: string;
}

interface ImportPreview {
  rows: ImportPreviewRow[];
  errors: ImportPreviewError[];
}

// ── 상수 ──────────────────────────────────────────────────────────

const CURRENCY_OPTIONS = [
  { value: "KRW", label: "KRW (₩)" },
  { value: "USD", label: "USD ($)" },
  { value: "EUR", label: "EUR (€)" },
  { value: "JPY", label: "JPY (¥)" },
  { value: "GBP", label: "GBP (£)" },
];

const BILLING_CYCLE_OPTIONS = [
  { value: "monthly", label: "월간" },
  { value: "yearly",  label: "연간" },
];

const EVENT_TYPE_OPTIONS = [
  { value: "price_change", label: "가격 변경" },
  { value: "cancelled",    label: "구독 해지" },
  { value: "resumed",      label: "구독 재개" },
  { value: "plan_change",  label: "플랜 변경" },
  { value: "memo",         label: "메모/기록" },
];

const PRICE_CHANGE_REASON_OPTIONS = [
  { value: "",               label: "선택 안 함" },
  { value: "가격 인상",     label: "가격 인상" },
  { value: "프로모션 종료", label: "프로모션 종료" },
  { value: "기타",           label: "기타" },
];

const EVENT_TYPE_LABELS: Record<HistoryEventType, string> = {
  price_change: "가격 변경",
  cancelled:    "구독 해지",
  resumed:      "구독 재개",
  plan_change:  "플랜 변경",
  memo:         "메모/기록",
};

const EVENT_TYPE_DOT_CLASS: Record<HistoryEventType, string> = {
  price_change: "dot-price",
  cancelled:    "dot-cancelled",
  resumed:      "dot-resumed",
  plan_change:  "dot-plan",
  memo:         "dot-memo",
};

const CYCLE_LABELS: Record<BillingCycle, string> = { monthly: "월간", yearly: "연간" };

// 구독 금액은 자기 통화로 표시 (환산 없음). 숫자 형식은 개인 설정 언어를 따른다.
function formatAmount(amount: number, currency: Currency): string {
  return formatMoney(amount, currency);
}

const TIMEZONE_CHOICES = ["Asia/Seoul", "Asia/Tokyo", "UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles"];

function timezoneOptions(current: string) {
  const list = current && !TIMEZONE_CHOICES.includes(current) ? [current, ...TIMEZONE_CHOICES] : TIMEZONE_CHOICES;
  return [{ value: "", label: "내 시간대 따름 (개인 설정)" }, ...list.map((z) => ({ value: z, label: z }))];
}

function formatDuration(days: number): string {
  const years = Math.floor(days / 365);
  const months = Math.floor((days % 365) / 30);
  if (years > 0 && months > 0) return `${years}년 ${months}개월 (${formatNumber(days)}일)`;
  if (years > 0) return `${years}년 (${formatNumber(days)}일)`;
  if (months > 0) return `${months}개월 (${formatNumber(days)}일)`;
  return `${formatNumber(days)}일`;
}

// 날짜끼리 비교 (YYYY-MM-DD, 개인 설정 시간대의 오늘 기준)
function daysUntil(dateStr: string): number {
  const toUtc = (s: string) => {
    const [y, m, d] = s.slice(0, 10).split("-").map(Number);
    return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
  };
  return Math.round((toUtc(dateStr) - toUtc(todayString())) / 86400000);
}

function todayStr(): string {
  return todayString();
}

// 새 구독·이력의 기본 통화 = 개인 설정의 표시 통화
function defaultCurrency(): Currency {
  return effectiveCurrency() as Currency;
}

// ── 빈 폼 ─────────────────────────────────────────────────────────

function emptyForm() {
  return {
    serviceName: "",
    currentAmount: "",
    currency: defaultCurrency(),
    billingCycle: "monthly" as BillingCycle,
    billingDay: "1",
    startedAt: todayStr(),
    category: "",
    url: "",
    billingTimezone: "",
  };
}

function emptyHistoryForm() {
  return {
    eventType: "price_change" as HistoryEventType,
    effectiveDate: todayStr(),
    amount: "",
    currency: defaultCurrency(),
    reason: "",
    note: "",
  };
}

// ── SubscriptionView ───────────────────────────────────────────────

export function SubscriptionView() {
  // 표시 설정(언어·시간대·통화)이 바뀌면 다시 그린다
  const displayCurrency = effectiveCurrency(useDisplayPrefs());
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 상세 패널
  const [selected, setSelected] = useState<Subscription | null>(null);
  const [history, setHistory] = useState<HistoryEvent[]>([]);
  const [cumulative, setCumulative] = useState<CumulativeResult | null>(null);
  const [notes, setNotes] = useState<SubscriptionNote[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [noteInput, setNoteInput] = useState("");
  const [noteSaving, setNoteSaving] = useState(false);

  // 모달
  const [addOpen, setAddOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // 파일 가져오기
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [importLoading, setImportLoading] = useState(false);
  const [importResult, setImportResult] = useState<string | null>(null);

  // 폼 상태
  const [form, setForm] = useState(emptyForm());
  const [historyForm, setHistoryForm] = useState(emptyHistoryForm());

  // 결제 (단계 14)
  const [tab, setTab] = useState<"list" | "calendar">("list");
  const [pending, setPending] = useState<PaymentOccurrence[]>([]);
  const [paying, setPaying] = useState<PaymentOccurrence | null>(null);
  const [payMessage, setPayMessage] = useState<string | null>(null);
  const [calendarKey, setCalendarKey] = useState(0);

  // ── 데이터 로드 ──────────────────────────────────────────────

  async function loadAll() {
    setLoading(true);
    setError(null);
    try {
      const [subsData, sumData, pendingData] = await Promise.all([
        apiCall<Subscription[]>("/api/subscription/services"),
        apiCall<Summary>(`/api/subscription/summary?currency=${displayCurrency}`),
        apiCall<PaymentOccurrence[]>("/api/subscription/payments/pending").catch(() => []),
      ]);
      setSubs(subsData ?? []);
      setSummary(sumData ?? null);
      setPending(pendingData ?? []);
      setCalendarKey((k) => k + 1);
    } catch {
      setError("데이터를 불러오지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }

  // 표시 통화가 바뀌면 요약을 그 통화로 다시 받는다
  useEffect(() => { void loadAll(); }, [displayCurrency]);

  async function loadDetail(sub: Subscription) {
    setSelected(sub);
    setHistory([]);
    setCumulative(null);
    setNotes([]);
    setNoteInput("");
    setDetailLoading(true);
    try {
      const [histData, cumData, notesData] = await Promise.all([
        apiCall<HistoryEvent[]>(`/api/subscription/services/${sub.id}/history`),
        apiCall<CumulativeResult>(`/api/subscription/services/${sub.id}/cumulative`),
        apiCall<SubscriptionNote[]>(`/api/subscription/services/${sub.id}/notes`),
      ]);
      setHistory(histData ?? []);
      setCumulative(cumData ?? null);
      setNotes(notesData ?? []);
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleAddNote() {
    if (!selected || !noteInput.trim()) return;
    setNoteSaving(true);
    try {
      const note = await apiCall<SubscriptionNote>(`/api/subscription/services/${selected.id}/notes`, {
        method: "POST",
        body: JSON.stringify({ content: noteInput.trim() }),
      });
      if (note) setNotes((prev) => [note, ...prev]);
      setNoteInput("");
    } finally {
      setNoteSaving(false);
    }
  }

  async function handleDeleteHistory(historyId: string) {
    if (!selected) return;
    await apiCall(`/api/subscription/services/${selected.id}/history/${historyId}`, { method: "DELETE" });
    setHistory((prev) => prev.filter((h) => h.id !== historyId));
  }

  async function handleDeleteNote(noteId: string) {
    if (!selected) return;
    await apiCall(`/api/subscription/services/${selected.id}/notes/${noteId}`, { method: "DELETE" });
    setNotes((prev) => prev.filter((n) => n.id !== noteId));
  }

  // ── 파일 가져오기 ─────────────────────────────────────────────

  function openImport() {
    setImportFile(null);
    setImportPreview(null);
    setImportResult(null);
    setImportOpen(true);
  }

  async function handleImportPreview(file: File) {
    setImportFile(file);
    setImportPreview(null);
    setImportResult(null);
    if (/\.xls$/i.test(file.name)) {
      setImportFile(null);
      setImportResult("오류: 예전 엑셀 형식(.xls)은 지원하지 않습니다. 엑셀에서 .xlsx(Excel 통합 문서)나 CSV로 저장한 뒤 올려 주세요.");
      return;
    }
    setImportLoading(true);
    try {
      const buf = await file.arrayBuffer();
      // 로그인 토큰(fs_token)·만료 시 갱신은 apiFetch가 맡는다 (예전: 로그인 표시값 fs_auth를 토큰으로 보내 401)
      const res = await apiFetchRaw("/api/subscription/import/preview", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Filename": encodeURIComponent(file.name),
        },
        body: buf,
      });
      const json = await res.json() as { success: boolean; data?: ImportPreview; error?: string };
      if (json.success && json.data) setImportPreview(json.data);
      else setImportResult(`오류: ${json.error ?? "파일을 읽지 못했습니다."}`);
    } finally {
      setImportLoading(false);
    }
  }

  async function handleImportCommit() {
    if (!importFile || !importPreview) return;
    setImportLoading(true);
    setImportResult(null);
    try {
      const buf = await importFile.arrayBuffer();
      const res = await apiFetchRaw("/api/subscription/import/commit", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Filename": encodeURIComponent(importFile.name),
        },
        body: buf,
      });
      const json = await res.json() as { success: boolean; data?: { imported: number; skipped: number }; error?: string };
      if (json.success && json.data) {
        setImportResult(`${json.data.imported}개 가져오기 완료${json.data.skipped > 0 ? ` (${json.data.skipped}개 건너뜀)` : ""}`);
        setImportPreview(null);
        setImportFile(null);
        await loadAll();
      } else {
        setImportResult(`오류: ${json.error ?? "알 수 없는 오류"}`);
      }
    } finally {
      setImportLoading(false);
    }
  }

  // ── 추가 ─────────────────────────────────────────────────────

  function openAdd() {
    setForm(emptyForm());
    setFormError(null);
    setAddOpen(true);
  }

  async function handleAdd() {
    if (!form.serviceName.trim()) { setFormError("서비스명을 입력해주세요."); return; }
    const amount = parseFloat(form.currentAmount);
    if (isNaN(amount) || amount < 0) { setFormError("금액을 올바르게 입력해주세요."); return; }
    const day = parseInt(form.billingDay);
    if (isNaN(day) || day < 1 || day > 31) { setFormError("결제일은 1~31 사이여야 합니다."); return; }

    setSaving(true);
    setFormError(null);
    try {
      await apiCall("/api/subscription/services", {
        method: "POST",
        body: JSON.stringify({
          serviceName: form.serviceName.trim(),
          currentAmount: amount,
          currency: form.currency,
          billingCycle: form.billingCycle,
          billingDay: day,
          startedAt: form.startedAt || undefined,
          category: form.category || undefined,
          url: form.url || undefined,
          billingTimezone: form.billingTimezone || null,
        }),
      });
      setAddOpen(false);
      await loadAll();
    } catch {
      setFormError("저장 중 오류가 발생했습니다.");
    } finally {
      setSaving(false);
    }
  }

  // ── 수정 ─────────────────────────────────────────────────────

  function openEdit() {
    if (!selected) return;
    setForm({
      serviceName: selected.serviceName,
      currentAmount: String(selected.currentAmount),
      currency: selected.currency,
      billingCycle: selected.billingCycle,
      billingDay: String(selected.billingDay),
      startedAt: selected.startedAt,
      category: selected.category ?? "",
      url: selected.url ?? "",
      billingTimezone: selected.billingTimezone ?? "",
    });
    setFormError(null);
    setEditOpen(true);
  }

  async function handleEdit() {
    if (!selected) return;
    const day = parseInt(form.billingDay);
    if (isNaN(day) || day < 1 || day > 31) { setFormError("결제일은 1~31 사이여야 합니다."); return; }

    setSaving(true);
    setFormError(null);
    try {
      await apiCall(`/api/subscription/services/${selected.id}`, {
        method: "PUT",
        body: JSON.stringify({
          serviceName: form.serviceName.trim() || undefined,
          currency: form.currency,
          billingCycle: form.billingCycle,
          billingDay: day,
          category: form.category || undefined,
          url: form.url || undefined,
          billingTimezone: form.billingTimezone || null,
        }),
      });
      setEditOpen(false);
      await loadAll();
      const updated = await apiCall<Subscription>(`/api/subscription/services/${selected.id}`);
      if (updated) setSelected(updated);
    } catch {
      setFormError("저장 중 오류가 발생했습니다.");
    } finally {
      setSaving(false);
    }
  }

  // ── 활성화 토글 ──────────────────────────────────────────────

  async function handleToggleActive() {
    if (!selected) return;
    const nowActive = selected.isActive;
    await apiCall(`/api/subscription/services/${selected.id}`, {
      method: "PUT",
      body: JSON.stringify({
        isActive: !nowActive,
        cancelledAt: nowActive ? todayStr() : null,
      }),
    });
    // 히스토리 자동 기록
    await apiCall(`/api/subscription/services/${selected.id}/history`, {
      method: "POST",
      body: JSON.stringify({
        eventType: nowActive ? "cancelled" : "resumed",
        effectiveDate: todayStr(),
      }),
    });
    setSelected(null);
    await loadAll();
  }

  // ── 히스토리 추가 ─────────────────────────────────────────────

  function openHistory() {
    if (!selected) return;
    setHistoryForm({
      ...emptyHistoryForm(),
      amount: String(selected.currentAmount),
      currency: selected.currency,
    });
    setFormError(null);
    setHistoryOpen(true);
  }

  async function handleAddHistory() {
    if (!selected) return;
    const isAmountEvent = historyForm.eventType === "price_change" || historyForm.eventType === "plan_change";

    if (isAmountEvent) {
      const amount = parseFloat(historyForm.amount);
      if (isNaN(amount) || amount < 0) { setFormError("금액을 올바르게 입력해주세요."); return; }
    }

    setSaving(true);
    setFormError(null);
    try {
      const isAmountEvent = historyForm.eventType === "price_change" || historyForm.eventType === "plan_change";
      const amount = parseFloat(historyForm.amount);
      await apiCall(`/api/subscription/services/${selected.id}/history`, {
        method: "POST",
        body: JSON.stringify({
          eventType: historyForm.eventType,
          effectiveDate: historyForm.effectiveDate,
          ...(isAmountEvent && { amount, currency: historyForm.currency }),
          reason: historyForm.reason || undefined,
          note: historyForm.note || undefined,
        }),
      });
      setHistoryOpen(false);
      await loadAll();
      await loadDetail(selected);
    } catch {
      setFormError("저장 중 오류가 발생했습니다.");
    } finally {
      setSaving(false);
    }
  }

  // ── 삭제 ─────────────────────────────────────────────────────

  async function handleDelete() {
    if (!selected) return;
    setSaving(true);
    try {
      await apiCall(`/api/subscription/services/${selected.id}`, { method: "DELETE" });
      setDeleteOpen(false);
      setSelected(null);
      await loadAll();
    } finally {
      setSaving(false);
    }
  }

  // ── 렌더 ─────────────────────────────────────────────────────

  if (loading) {
    return (
      <section className="panel">
        <div className="sub-header"><h2>정기 구독</h2></div>
        <div className="sub-summary-row">
          {[1,2,3].map((i) => <Skeleton key={i} variant="rect" height={80} />)}
        </div>
        <div className="sub-grid">
          {[1,2,3].map((i) => <Skeleton key={i} variant="rect" height={130} />)}
        </div>
      </section>
    );
  }

  return (
    <>
      <section className="panel">
        <div className="sub-header">
          <h2>정기 구독</h2>
          <div style={{ display: "flex", gap: "0.5rem" }}>
            <Button variant="ghost" size="sm" onClick={openImport}>가져오기</Button>
            <Button variant="primary" size="sm" onClick={openAdd}>+ 구독 추가</Button>
          </div>
        </div>

        {error && (
          <div style={{ marginBottom: "1rem" }}>
            <Alert variant="error">{error}</Alert>
          </div>
        )}

        {summary && (
          <div className="sub-summary-row">
            <div className="sub-stat-card">
              <div className="stat-label">월간 구독료</div>
              <div className="stat-value">{formatMoney(summary.totalMonthly, summary.currency)}</div>
              <div className="stat-sub">연간 {formatMoney(summary.totalYearly, summary.currency)}</div>
              {summary.byCurrency
                .filter((b) => b.currency !== summary.currency && b.converted !== null)
                .map((b) => (
                  <div key={b.currency} className="stat-sub stat-rate">
                    {formatMoney(b.monthly, b.currency)} → {formatMoney(b.converted ?? 0, summary.currency)}
                    {b.rateDate && ` (${b.rateDate} 환율)`}
                  </div>
                ))}
              {summary.unconverted.map((u) => (
                <div key={u.currency} className="stat-sub stat-warn">
                  {formatMoney(u.monthly, u.currency)} 환산 못 함 (합계 제외)
                </div>
              ))}
            </div>
            <div className="sub-stat-card">
              <div className="stat-label">활성 구독</div>
              <div className="stat-value">{summary.activeCount}개</div>
              <div className="stat-sub">비활성 {summary.inactiveCount}개</div>
            </div>
            <div className="sub-stat-card">
              <div className="stat-label">다음 결제일</div>
              <div className="stat-value">
                {summary.nextPaymentDate ? `D-${daysUntil(summary.nextPaymentDate)}` : "—"}
              </div>
              <div className="stat-sub">
                {summary.nextPaymentServices.slice(0, 2).join(", ") || "—"}
              </div>
            </div>
          </div>
        )}

        {payMessage && (
          <div style={{ marginBottom: "0.75rem" }}>
            <Alert variant="success">{payMessage}</Alert>
          </div>
        )}

        <PendingPayments items={pending} onOpen={setPaying} />

        <div className="sub-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "list"} className={tab === "list" ? "active" : ""} onClick={() => setTab("list")}>구독 목록</button>
          <button type="button" role="tab" aria-selected={tab === "calendar"} className={tab === "calendar" ? "active" : ""} onClick={() => setTab("calendar")}>결제 캘린더</button>
        </div>

        {tab === "calendar" ? (
          <PaymentCalendar refreshKey={calendarKey} onOpen={setPaying} />
        ) : subs.length === 0 ? (
          <EmptyState
            icon="💳"
            title="구독 서비스가 없습니다"
            description="+ 구독 추가 버튼으로 첫 구독을 등록해보세요."
          />
        ) : (
          <div className="sub-grid">
            {subs.map((sub) => {
              const days = daysUntil(sub.nextPaymentDate);
              return (
                <div
                  key={sub.id}
                  className={`sub-card${sub.isActive ? "" : " inactive"}`}
                  onClick={() => void loadDetail(sub)}
                >
                  <div className="sub-card-top">
                    <span className="sub-card-name">{sub.serviceName}</span>
                    <span className={`sub-badge ${sub.isActive ? "active" : "inactive"}`}>
                      {sub.isActive ? "활성" : "비활성"}
                    </span>
                  </div>
                  <div className="sub-card-amount">
                    {formatAmount(sub.currentAmount, sub.currency)}
                    <span style={{ fontSize: "0.75rem", fontWeight: 400, color: "var(--text-muted)", marginLeft: "0.35rem" }}>
                      / {CYCLE_LABELS[sub.billingCycle]}
                    </span>
                  </div>
                  <div className="sub-card-meta">
                    {sub.category && <span>{sub.category}</span>}
                    <span className={days <= 3 ? "next-date" : ""}>
                      다음 결제일: {formatDate(sub.nextPaymentDate)} {sub.isActive ? `(D-${days})` : ""}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* ── 상세 패널 ─────────────────────────────────── */}
      {selected && (
        <div className="sub-detail-overlay" onClick={() => setSelected(null)}>
          <div className="sub-detail-panel" onClick={(e) => e.stopPropagation()}>
            <div className="sub-detail-header">
              <div>
                <h3>{selected.serviceName}</h3>
                <span
                  className={`sub-badge ${selected.isActive ? "active" : "inactive"}`}
                  style={{ marginTop: 4, display: "inline-block" }}
                >
                  {selected.isActive ? "활성" : "비활성"}
                </span>
              </div>
              <div className="sub-detail-header-actions">
                <Button size="sm" variant="ghost" onClick={openHistory}>+ 히스토리</Button>
                <Button size="sm" variant="ghost" onClick={openEdit}>수정</Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(null)}>✕</Button>
              </div>
            </div>

            <div className="sub-detail-body">
              <div className="sub-detail-section">
                <h4>기본 정보</h4>
                <div className="sub-detail-grid">
                  <div className="sub-detail-item">
                    <div className="di-label">현재 금액</div>
                    <div className="di-value">{formatAmount(selected.currentAmount, selected.currency)}</div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">결제 주기</div>
                    <div className="di-value">{CYCLE_LABELS[selected.billingCycle]} · 매 {selected.billingDay}일</div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">다음 결제일</div>
                    <div className="di-value">{formatDate(selected.nextPaymentDate)}</div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">구독 시작일</div>
                    <div className="di-value">{formatDate(selected.startedAt)}</div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">결제 시간대</div>
                    <div className="di-value">{selected.billingTimezone ?? "내 시간대 따름"}</div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">카테고리</div>
                    <div className="di-value">{selected.category ?? "—"}</div>
                  </div>
                  {selected.url && (
                    <div className="sub-detail-item" style={{ gridColumn: "1 / -1" }}>
                      <div className="di-label">URL</div>
                      <div className="di-value">
                        <a href={selected.url} target="_blank" rel="noopener noreferrer"
                          style={{ color: "var(--accent)", wordBreak: "break-all" }}>
                          {selected.url}
                        </a>
                      </div>
                    </div>
                  )}
                  {selected.description && (
                    <div className="sub-detail-item" style={{ gridColumn: "1 / -1" }}>
                      <div className="di-label">비고</div>
                      <div className="di-value" style={{ whiteSpace: "pre-wrap" }}>
                        {selected.description}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="sub-divider" />

              <div className="sub-detail-section">
                <h4>누적 통계</h4>
                {detailLoading ? (
                  <Skeleton variant="rect" height={100} />
                ) : cumulative ? (
                  <div className="sub-cumulative-grid">
                    <div className="sub-cumul-item">
                      <div className="ci-label">전체 누적</div>
                      <div className="ci-value">{formatAmount(cumulative.totalPaid, cumulative.currency)}</div>
                    </div>
                    <div className="sub-cumul-item">
                      <div className="ci-label">현재 가격 누적</div>
                      <div className="ci-value">{formatAmount(cumulative.currentPricePaid, cumulative.currency)}</div>
                    </div>
                    <div className="sub-cumul-item">
                      <div className="ci-label">월 평균</div>
                      <div className="ci-value">{formatAmount(cumulative.averageMonthly, cumulative.currency)}</div>
                    </div>
                    <div className="sub-cumul-item">
                      <div className="ci-label">사용 기간</div>
                      <div className="ci-value">{formatDuration(cumulative.activeDays ?? cumulative.daysSinceStart)}</div>
                    </div>
                    <div className="sub-cumul-item" style={{ gridColumn: "1 / -1" }}>
                      <div className="ci-label">일정상 결제 {cumulative.expectedCount}회 · 결제됨으로 확인 {cumulative.confirmedCount}회</div>
                      <div className="ci-value" style={{ fontSize: "0.9rem" }}>
                        {cumulative.confirmedByCurrency.length === 0
                          ? "확인된 결제 없음"
                          : cumulative.confirmedByCurrency.map((c) => formatMoney(c.amount, c.currency)).join(" + ")}
                      </div>
                      <div className="ci-label" style={{ marginTop: 4 }}>
                        위 누적은 일정으로 계산한 예상 금액입니다 (해지 기간 제외, 가격 이력 반영)
                        {cumulative.mixedCurrencies && " · 통화가 섞여 있어 구독 통화 금액만 더함"}
                      </div>
                    </div>
                  </div>
                ) : (
                  <span style={{ fontSize: "0.82rem", color: "var(--text-faint)" }}>데이터 없음</span>
                )}
              </div>

              <div className="sub-divider" />

              <div className="sub-detail-section">
                <h4>히스토리</h4>
                {detailLoading ? (
                  <Skeleton variant="rect" height={80} />
                ) : history.length === 0 ? (
                  <span style={{ fontSize: "0.82rem", color: "var(--text-faint)" }}>히스토리 없음</span>
                ) : (
                  <div className="sub-history-timeline">
                    {[...history].reverse().map((h) => (
                      <div key={h.id} className="sub-history-item">
                        <div className={`sub-history-dot ${EVENT_TYPE_DOT_CLASS[h.eventType]}`} />
                        <div className="sub-history-content">
                          <div className="sub-history-event-type">{EVENT_TYPE_LABELS[h.eventType]}</div>
                          {h.amount !== null && h.currency !== null && (
                            <div className="sub-history-amount">{formatAmount(h.amount, h.currency)}</div>
                          )}
                          <div className="sub-history-date">적용일: {formatDate(h.effectiveDate)}</div>
                          {h.reason && <div className="sub-history-reason">{h.reason}</div>}
                          {h.note && <div className="sub-history-reason">{h.note}</div>}
                        </div>
                        <button
                          className="sub-note-del-btn"
                          onClick={() => void handleDeleteHistory(h.id)}
                          title="삭제"
                        >
                          ✕
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="sub-divider" />

              <div className="sub-detail-section">
                <h4>비고/메모</h4>
                <div className="sub-notes-table">
                  <div className="sub-note-input-row">
                    <input
                      className="sub-note-input"
                      placeholder="메모 입력 후 Enter 또는 추가 클릭"
                      value={noteInput}
                      onChange={(e) => setNoteInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void handleAddNote(); }}}
                      disabled={noteSaving}
                    />
                    <button
                      className="sub-note-add-btn"
                      onClick={() => void handleAddNote()}
                      disabled={noteSaving || !noteInput.trim()}
                    >
                      추가
                    </button>
                  </div>
                  {detailLoading ? (
                    <Skeleton variant="rect" height={60} />
                  ) : notes.length === 0 ? (
                    <div className="sub-note-empty">메모가 없습니다.</div>
                  ) : (
                    <table className="sub-note-list">
                      <tbody>
                        {notes.map((n) => (
                          <tr key={n.id}>
                            <td className="sub-note-date">
                              {formatDate(n.createdAt)}
                            </td>
                            <td className="sub-note-content">{n.content}</td>
                            <td className="sub-note-delete">
                              <button
                                className="sub-note-del-btn"
                                onClick={() => void handleDeleteNote(n.id)}
                                title="삭제"
                              >
                                ✕
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              <div className="sub-divider" />

              <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", padding: "1rem 0 0" }}>
                <Button size="sm" variant="ghost" onClick={() => void handleToggleActive()}>
                  {selected.isActive ? "구독 해지" : "구독 재개"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  style={{ color: "var(--err)" }}
                  onClick={() => setDeleteOpen(true)}
                >
                  삭제
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── 추가 모달 ─────────────────────────────────── */}
      <Modal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="구독 추가"
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAddOpen(false)} disabled={saving}>취소</Button>
            <Button variant="primary" onClick={() => void handleAdd()} disabled={saving}>
              {saving ? <Spinner size="sm" /> : "저장"}
            </Button>
          </>
        }
      >
        <SubscriptionForm form={form} onChange={setForm} error={formError} />
      </Modal>

      {/* ── 수정 모달 ─────────────────────────────────── */}
      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="구독 수정"
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditOpen(false)} disabled={saving}>취소</Button>
            <Button variant="primary" onClick={() => void handleEdit()} disabled={saving}>
              {saving ? <Spinner size="sm" /> : "저장"}
            </Button>
          </>
        }
      >
        <SubscriptionForm form={form} onChange={setForm} error={formError} />
      </Modal>

      {/* ── 히스토리 추가 모달 ───────────────────────── */}
      <Modal
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        title="히스토리 추가"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setHistoryOpen(false)} disabled={saving}>취소</Button>
            <Button variant="primary" onClick={() => void handleAddHistory()} disabled={saving}>
              {saving ? <Spinner size="sm" /> : "저장"}
            </Button>
          </>
        }
      >
        <div className="sub-form">
          {formError && <Alert variant="error">{formError}</Alert>}
          <FormField label="이벤트 유형" required>
            <Select
              options={EVENT_TYPE_OPTIONS}
              value={historyForm.eventType}
              onChange={(e) => setHistoryForm((p) => ({
                ...p,
                eventType: e.target.value as HistoryEventType,
              }))}
            />
          </FormField>
          <FormField label="적용일" required>
            <Input
              type="date"
              value={historyForm.effectiveDate}
              onChange={(e) => setHistoryForm((p) => ({ ...p, effectiveDate: e.target.value }))}
            />
          </FormField>
          {(historyForm.eventType === "price_change" || historyForm.eventType === "plan_change") && (
            <div className="sub-form-row">
              <FormField label="금액" required>
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  value={historyForm.amount}
                  onChange={(e) => setHistoryForm((p) => ({ ...p, amount: e.target.value }))}
                />
              </FormField>
              <FormField label="통화">
                <Select
                  options={CURRENCY_OPTIONS}
                  value={historyForm.currency}
                  onChange={(e) => setHistoryForm((p) => ({ ...p, currency: e.target.value as Currency }))}
                />
              </FormField>
            </div>
          )}
          {historyForm.eventType === "price_change" && (
            <FormField label="변경 사유">
              <Select
                options={PRICE_CHANGE_REASON_OPTIONS}
                value={historyForm.reason}
                onChange={(e) => setHistoryForm((p) => ({ ...p, reason: e.target.value }))}
              />
            </FormField>
          )}
          <FormField label="메모">
            <Textarea
              rows={2}
              value={historyForm.note}
              onChange={(e) => setHistoryForm((p) => ({ ...p, note: e.target.value }))}
              placeholder="추가 메모 (선택)"
            />
          </FormField>
        </div>
      </Modal>

      {/* ── 삭제 확인 모달 ───────────────────────────── */}
      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="구독 삭제"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)} disabled={saving}>취소</Button>
            <Button
              variant="primary"
              style={{ background: "var(--err)", borderColor: "var(--err)" }}
              onClick={() => void handleDelete()}
              disabled={saving}
            >
              {saving ? <Spinner size="sm" /> : "삭제"}
            </Button>
          </>
        }
      >
        <p style={{ color: "var(--text-muted)", margin: 0 }}>
          <strong style={{ color: "var(--text)" }}>{selected?.serviceName}</strong> 구독을 삭제하면
          히스토리도 함께 삭제됩니다. 계속하시겠습니까?
        </p>
      </Modal>

      {/* ── 결제 확인 (결제됨 · 이번엔 안 됨 · 취소) ───────── */}
      <ConfirmPaymentModal
        occurrence={paying}
        onClose={() => setPaying(null)}
        onDone={(msg) => {
          setPaying(null);
          setPayMessage(msg);
          void loadAll();
        }}
      />

      {/* ── 파일 가져오기 모달 ──────────────────────────── */}
      <Modal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        title="구독 가져오기"
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportOpen(false)} disabled={importLoading}>닫기</Button>
            {importPreview && importPreview.rows.length > 0 && (
              <Button variant="primary" onClick={() => void handleImportCommit()} disabled={importLoading}>
                {importLoading ? <Spinner size="sm" /> : `${importPreview.rows.length}개 가져오기`}
              </Button>
            )}
          </>
        }
      >
        <div className="sub-form">
          <p style={{ fontSize: "0.85rem", color: "var(--text-muted)", margin: "0 0 0.75rem" }}>
            CSV, XLSX 파일을 업로드하세요. (예전 .xls 파일은 엑셀에서 .xlsx로 저장한 뒤 올려 주세요)<br />
            필수 컬럼: <strong>서비스명</strong>, <strong>금액</strong>, <strong>결제일</strong> (1~31)
          </p>
          <input
            type="file"
            accept=".csv,.xlsx"
            style={{ display: "block", marginBottom: "0.75rem", color: "var(--text)" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleImportPreview(file);
            }}
            disabled={importLoading}
          />

          {importLoading && (
            <div style={{ display: "flex", justifyContent: "center", padding: "1rem" }}>
              <Spinner size="md" />
            </div>
          )}

          {importResult && (
            <Alert variant={importResult.startsWith("오류") ? "error" : "success"}>
              {importResult}
            </Alert>
          )}

          {importPreview && !importLoading && (
            <>
              {importPreview.errors.length > 0 && (
                <div style={{ marginBottom: "0.75rem" }}>
                  <Alert variant="error">
                    {importPreview.errors.length}개 행 오류:&nbsp;
                    {importPreview.errors.slice(0, 3).map((e) => `${e.row}행 — ${e.message}`).join(", ")}
                    {importPreview.errors.length > 3 ? ` 외 ${importPreview.errors.length - 3}개` : ""}
                  </Alert>
                </div>
              )}
              {importPreview.rows.length > 0 ? (
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", fontSize: "0.8rem", borderCollapse: "collapse" }}>
                    <thead>
                      <tr style={{ borderBottom: "1px solid var(--border)" }}>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>서비스명</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "right", color: "var(--text-muted)" }}>금액</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>통화</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>주기</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>결제일</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>시작일</th>
                      </tr>
                    </thead>
                    <tbody>
                      {importPreview.rows.slice(0, 10).map((row, i) => (
                        <tr key={i} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text)" }}>{row.serviceName}</td>
                          <td style={{ padding: "0.3rem 0.5rem", textAlign: "right", color: "var(--text)" }}>{row.currentAmount.toLocaleString()}</td>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text-muted)" }}>{row.currency}</td>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text-muted)" }}>{row.billingCycle === "monthly" ? "월간" : "연간"}</td>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text-muted)" }}>{row.billingDay}일</td>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text-muted)" }}>{row.startedAt ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {importPreview.rows.length > 10 && (
                    <p style={{ fontSize: "0.78rem", color: "var(--text-faint)", marginTop: "0.5rem" }}>
                      ... 외 {importPreview.rows.length - 10}개 항목
                    </p>
                  )}
                </div>
              ) : (
                <p style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>가져올 데이터가 없습니다.</p>
              )}
            </>
          )}
        </div>
      </Modal>
    </>
  );
}

// ── 공통 폼 컴포넌트 ──────────────────────────────────────────────

type FormState = ReturnType<typeof emptyForm>;

function SubscriptionForm({
  form,
  onChange,
  error,
}: {
  form: FormState;
  onChange: (f: FormState) => void;
  error: string | null;
}) {
  const set = (key: keyof FormState) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onChange({ ...form, [key]: e.target.value });

  return (
    <div className="sub-form">
      {error && <Alert variant="error">{error}</Alert>}
      <FormField label="서비스명" required>
        <Input
          value={form.serviceName}
          onChange={set("serviceName")}
          placeholder="Netflix, Spotify..."
        />
      </FormField>
      <div className="sub-form-row">
        <FormField label="금액" required>
          <Input
            type="number"
            min={0}
            step="0.01"
            value={form.currentAmount}
            onChange={set("currentAmount")}
          />
        </FormField>
        <FormField label="통화">
          <Select
            options={CURRENCY_OPTIONS}
            value={form.currency}
            onChange={(e) => onChange({ ...form, currency: e.target.value as Currency })}
          />
        </FormField>
      </div>
      <div className="sub-form-row">
        <FormField label="결제 주기">
          <Select
            options={BILLING_CYCLE_OPTIONS}
            value={form.billingCycle}
            onChange={(e) => onChange({ ...form, billingCycle: e.target.value as BillingCycle })}
          />
        </FormField>
        <FormField label="결제일" required>
          <Input
            type="number"
            min={1}
            max={31}
            value={form.billingDay}
            onChange={set("billingDay")}
            placeholder="1~31"
          />
        </FormField>
      </div>
      <FormField label="구독 시작일" required>
        <Input
          type="date"
          value={form.startedAt}
          onChange={set("startedAt")}
        />
      </FormField>
      <FormField label="결제 시간대" helpText="결제일의 &quot;오늘&quot;을 이 시간대로 판단합니다 (해외 서비스면 그 나라 시간대)">
        <Select
          options={timezoneOptions(form.billingTimezone)}
          value={form.billingTimezone}
          onChange={(e) => onChange({ ...form, billingTimezone: e.target.value })}
        />
      </FormField>
      <FormField label="카테고리">
        <Input
          value={form.category}
          onChange={set("category")}
          placeholder="스트리밍, 클라우드..."
        />
      </FormField>
      <FormField label="URL">
        <Input
          value={form.url}
          onChange={set("url")}
          placeholder="https://..."
        />
      </FormField>
    </div>
  );
}
