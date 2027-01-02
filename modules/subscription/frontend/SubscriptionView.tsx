import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "./subscription.css";

import {
  Alert,
  Button,
  EmptyState,
  FormField,
  Icon,
  Input,
  Modal,
  Select,
  Skeleton,
  Spinner,
  Textarea,
  useToast,
} from "@fieldstack/controls";
import { apiCall, apiFetch as apiFetchRaw } from "../../../apps/web/src/lib/apiFetch";
import { translatedLabels } from "../../../apps/web/src/i18n/moduleT";
import { registerModuleLocale } from "../../../apps/web/src/i18n/registerModuleLocale";
import {
  amountStep,
  effectiveCurrency,
  formatDate,
  formatMoney,
  formatNumber,
  todayString,
  useDisplayPrefs,
} from "../../../apps/web/src/lib/displayPrefs";

import { dDay, yearlyDate } from "./dateText";
import { editRequestBody } from "./editRequest";
import { t } from "./i18n";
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

const billingCycleOptions = () => [
  { value: "monthly", label: t("cycle.monthly") },
  { value: "yearly", label: t("cycle.yearly") },
];

const EVENT_TYPES: HistoryEventType[] = ["price_change", "cancelled", "resumed", "plan_change", "memo"];
const eventTypeOptions = () => EVENT_TYPES.map((value) => ({ value, label: EVENT_TYPE_LABELS[value] }));

// 값은 저장되는 문장이라 그대로 두고(예전 기록과 맞춤), 화면 이름만 번역한다
const priceChangeReasonOptions = () => [
  { value: "", label: t("reason.none") },
  { value: "가격 인상", label: t("reason.priceIncrease") },
  { value: "프로모션 종료", label: t("reason.promoEnded") },
  { value: "기타", label: t("reason.other") },
];

const EVENT_TYPE_LABELS: Record<HistoryEventType, string> = translatedLabels(t, "event", ["price_change", "cancelled", "resumed", "plan_change", "memo"]);

const EVENT_TYPE_DOT_CLASS: Record<HistoryEventType, string> = {
  price_change: "dot-price",
  cancelled:    "dot-cancelled",
  resumed:      "dot-resumed",
  plan_change:  "dot-plan",
  memo:         "dot-memo",
};

const CYCLE_LABELS: Record<BillingCycle, string> = translatedLabels(t, "cycle", ["monthly", "yearly"]);

// 구독 금액은 자기 통화로 표시 (환산 없음). 숫자 형식은 개인 설정 언어를 따른다.
function formatAmount(amount: number, currency: Currency): string {
  return formatMoney(amount, currency);
}

const TIMEZONE_CHOICES = ["Asia/Seoul", "Asia/Tokyo", "UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles"];

function timezoneOptions(current: string) {
  const list = current && !TIMEZONE_CHOICES.includes(current) ? [current, ...TIMEZONE_CHOICES] : TIMEZONE_CHOICES;
  return [{ value: "", label: t("timezone.followMine") }, ...list.map((z) => ({ value: z, label: z }))];
}

function formatDuration(days: number): string {
  const years = Math.floor(days / 365);
  const months = Math.floor((days % 365) / 30);
  const d = formatNumber(days);
  if (years > 0 && months > 0) return t("duration.ym", { years, months, days: d });
  if (years > 0) return t("duration.y", { years, days: d });
  if (months > 0) return t("duration.m", { months, days: d });
  return t("duration.d", { days: d });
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

/** 서버가 알려 준 까닭. 까닭이 없는 서버 오류(500)면 정해 둔 문장 */
function saveErrorText(err: unknown): string {
  const { message } = err as Error;
  return message && message !== "Internal server error" ? message : t("form.saveFailed");
}

export function SubscriptionView() {
  // 언어를 바꾸면 모듈 화면 전체를 다시 그린다 (문구는 ./i18n의 t)
  useTranslation("subscription");
  // 표시 설정(언어·시간대·통화)이 바뀌면 다시 그린다
  const displayCurrency = effectiveCurrency(useDisplayPrefs());
  const { toast } = useToast();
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

  /** 창 밖에서 누르는 일(끄기·지우기·메모)이 실패하면 알린다 */
  function notifyFailure() {
    toast({ variant: "error", message: t("form.saveFailed") });
  }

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
      setError(t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }

  // 표시 통화가 바뀌면 요약을 그 통화로 다시 받는다
  useEffect(() => { void loadAll(); }, [displayCurrency]);

  // 구독을 잇달아 누르면 늦게 온 앞 구독의 답이 지금 상세를 덮지 않게
  const detailRequest = useRef(0);

  async function loadDetail(sub: Subscription) {
    const request = ++detailRequest.current;
    setSelected(sub);
    setHistory([]);
    setCumulative(null);
    setNotes([]);
    setNoteInput("");
    setDetailLoading(true);
    try {
      const [histData, cumData, notesData] = await Promise.all([
        apiCall<HistoryEvent[]>(`/api/subscription/services/${sub.id}/history`),
        // 가격 기록이 하나도 없으면 누적은 없다(404) — 이력·메모는 그대로 보인다
        apiCall<CumulativeResult>(`/api/subscription/services/${sub.id}/cumulative`).catch(() => null),
        apiCall<SubscriptionNote[]>(`/api/subscription/services/${sub.id}/notes`),
      ]);
      if (request !== detailRequest.current) return;
      setHistory(histData ?? []);
      setCumulative(cumData ?? null);
      setNotes(notesData ?? []);
    } catch {
      if (request === detailRequest.current) toast({ variant: "error", message: t("loadFailed") });
    } finally {
      if (request === detailRequest.current) setDetailLoading(false);
    }
  }

  /** 바꾼 뒤 열려 있는 상세를 서버 값으로 다시 (지금 금액·누적·이력) */
  async function reloadDetail(sub: Subscription) {
    await loadDetail((await apiCall<Subscription>(`/api/subscription/services/${sub.id}`)) ?? sub);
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
    } catch {
      notifyFailure();
    } finally {
      setNoteSaving(false);
    }
  }

  async function handleDeleteHistory(historyId: string) {
    if (!selected) return;
    try {
      await apiCall(`/api/subscription/services/${selected.id}/history/${historyId}`, { method: "DELETE" });
      await Promise.all([loadAll(), reloadDetail(selected)]);
    } catch {
      notifyFailure();
    }
  }

  async function handleDeleteNote(noteId: string) {
    if (!selected) return;
    try {
      await apiCall(`/api/subscription/services/${selected.id}/notes/${noteId}`, { method: "DELETE" });
      setNotes((prev) => prev.filter((n) => n.id !== noteId));
    } catch {
      notifyFailure();
    }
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
      setImportResult(`${t("import.errorPrefix")} ${t("import.xlsUnsupported")}`);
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
      else setImportResult(`${t("import.errorPrefix")} ${json.error ?? t("import.readFailed")}`);
    } catch {
      setImportResult(`${t("import.errorPrefix")} ${t("import.readFailed")}`);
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
        setImportResult(`${t("import.done", { count: json.data.imported })}${json.data.skipped > 0 ? ` ${t("import.skipped", { count: json.data.skipped })}` : ""}`);
        setImportPreview(null);
        setImportFile(null);
        await loadAll();
      } else {
        setImportResult(`${t("import.errorPrefix")} ${json.error ?? t("import.unknownError")}`);
      }
    } catch {
      setImportResult(`${t("import.errorPrefix")} ${t("import.unknownError")}`);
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
    if (!form.serviceName.trim()) { setFormError(t("form.needService")); return; }
    const amount = parseFloat(form.currentAmount);
    if (isNaN(amount) || amount < 0) { setFormError(t("form.amountInvalid")); return; }
    const day = parseInt(form.billingDay);
    if (isNaN(day) || day < 1 || day > 31) { setFormError(t("form.dayInvalid")); return; }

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
    } catch (err) {
      setFormError(saveErrorText(err));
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
    if (isNaN(day) || day < 1 || day > 31) { setFormError(t("form.dayInvalid")); return; }

    setSaving(true);
    setFormError(null);
    try {
      await apiCall(`/api/subscription/services/${selected.id}`, {
        method: "PUT",
        body: JSON.stringify(editRequestBody(form, day)),
      });
      setEditOpen(false);
      await Promise.all([loadAll(), reloadDetail(selected)]);
    } catch (err) {
      setFormError(saveErrorText(err));
    } finally {
      setSaving(false);
    }
  }

  // ── 활성화 토글 ──────────────────────────────────────────────

  async function handleToggleActive() {
    if (!selected) return;
    const nowActive = selected.isActive;
    try {
      await apiCall(`/api/subscription/services/${selected.id}`, {
        method: "PUT",
        body: JSON.stringify({
          isActive: !nowActive,
          cancelledAt: nowActive ? todayStr() : null,
        }),
      });
      setSelected(null);
      // 히스토리 자동 기록
      await apiCall(`/api/subscription/services/${selected.id}/history`, {
        method: "POST",
        body: JSON.stringify({
          eventType: nowActive ? "cancelled" : "resumed",
          effectiveDate: todayStr(),
        }),
      });
    } catch {
      notifyFailure();
    }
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
      if (isNaN(amount) || amount < 0) { setFormError(t("form.amountInvalid")); return; }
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
      await Promise.all([loadAll(), reloadDetail(selected)]);
    } catch (err) {
      setFormError(saveErrorText(err));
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
    } catch {
      notifyFailure();
    } finally {
      setSaving(false);
    }
  }

  // ── 렌더 ─────────────────────────────────────────────────────

  if (loading) {
    return (
      <section className="panel">
        <div className="sub-header"><h2>{t("title")}</h2></div>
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
          <h2>{t("title")}</h2>
          <div style={{ display: "flex", gap: "0.5rem" }}>
            <Button variant="ghost" size="sm" onClick={openImport}>{t("import.button")}</Button>
            <Button variant="primary" size="sm" onClick={openAdd}><Icon name="plus" /> {t("add")}</Button>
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
              <div className="stat-label">{t("summary.monthly")}</div>
              <div className="stat-value">{formatMoney(summary.totalMonthly, summary.currency)}</div>
              <div className="stat-sub">{t("summary.yearly", { amount: formatMoney(summary.totalYearly, summary.currency) })}</div>
              {summary.byCurrency
                .filter((b) => b.currency !== summary.currency && b.converted !== null)
                .map((b) => (
                  <div key={b.currency} className="stat-sub stat-rate">
                    {formatMoney(b.monthly, b.currency)} <Icon name="arrow-right" size="sm" /> {formatMoney(b.converted ?? 0, summary.currency)}
                    {b.rateDate && ` ${t("summary.rateOn", { date: b.rateDate })}`}
                  </div>
                ))}
              {summary.unconverted.map((u) => (
                <div key={u.currency} className="stat-sub stat-warn">
                  {t("summary.unconverted", { amount: formatMoney(u.monthly, u.currency) })}
                </div>
              ))}
            </div>
            <div className="sub-stat-card">
              <div className="stat-label">{t("summary.active")}</div>
              <div className="stat-value">{t("count", { count: summary.activeCount })}</div>
              <div className="stat-sub">{t("summary.inactive", { count: summary.inactiveCount })}</div>
            </div>
            <div className="sub-stat-card">
              <div className="stat-label">{t("nextPayment")}</div>
              <div className="stat-value">
                {summary.nextPaymentDate ? dDay(daysUntil(summary.nextPaymentDate)) : "—"}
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
          <button type="button" role="tab" aria-selected={tab === "list"} className={tab === "list" ? "active" : ""} onClick={() => setTab("list")}>{t("tabs.list")}</button>
          <button type="button" role="tab" aria-selected={tab === "calendar"} className={tab === "calendar" ? "active" : ""} onClick={() => setTab("calendar")}>{t("tabs.calendar")}</button>
        </div>

        {tab === "calendar" ? (
          <PaymentCalendar refreshKey={calendarKey} onOpen={setPaying} />
        ) : subs.length === 0 ? (
          <EmptyState
            icon="calendar-sync"
            title={t("empty.title")}
            description={t("empty.desc")}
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
                      {sub.isActive ? t("active") : t("inactive")}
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
                      {t("nextPaymentOn", { date: formatDate(sub.nextPaymentDate) })} {sub.isActive ? `(${dDay(days)})` : ""}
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
                  {selected.isActive ? t("active") : t("inactive")}
                </span>
              </div>
              <div className="sub-detail-header-actions">
                <Button size="sm" variant="ghost" onClick={openHistory} aria-label={t("history.addTitle")}><Icon name="plus" /> {t("history.add")}</Button>
                <Button size="sm" variant="ghost" onClick={openEdit}>{t("edit")}</Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(null)} aria-label={t("close")}><Icon name="x" /></Button>
              </div>
            </div>

            <div className="sub-detail-body">
              <div className="sub-detail-section">
                <h4>{t("detail.basic")}</h4>
                <div className="sub-detail-grid">
                  <div className="sub-detail-item">
                    <div className="di-label">{t("detail.currentAmount")}</div>
                    <div className="di-value">{formatAmount(selected.currentAmount, selected.currency)}</div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">{t("form.cycle")}</div>
                    <div className="di-value">
                      {CYCLE_LABELS[selected.billingCycle]} · {selected.billingCycle === "yearly"
                        ? t("detail.everyYear", { date: formatDate(yearlyDate(selected.nextPaymentDate, selected.billingDay), { year: undefined, month: "long", day: "numeric" }) })
                        : t("detail.everyDay", { day: selected.billingDay })}
                    </div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">{t("nextPayment")}</div>
                    <div className="di-value">{formatDate(selected.nextPaymentDate)}</div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">{t("form.startedAt")}</div>
                    <div className="di-value">{formatDate(selected.startedAt)}</div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">{t("form.timezone")}</div>
                    <div className="di-value">{selected.billingTimezone ?? t("timezone.followMineShort")}</div>
                  </div>
                  <div className="sub-detail-item">
                    <div className="di-label">{t("form.category")}</div>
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
                      <div className="di-label">{t("detail.description")}</div>
                      <div className="di-value" style={{ whiteSpace: "pre-wrap" }}>
                        {selected.description}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="sub-divider" />

              <div className="sub-detail-section">
                <h4>{t("detail.cumulative")}</h4>
                {detailLoading ? (
                  <Skeleton variant="rect" height={100} />
                ) : cumulative ? (
                  <div className="sub-cumulative-grid">
                    <div className="sub-cumul-item">
                      <div className="ci-label">{t("detail.totalCumulative")}</div>
                      <div className="ci-value">{formatAmount(cumulative.totalPaid, cumulative.currency)}</div>
                    </div>
                    <div className="sub-cumul-item">
                      <div className="ci-label">{t("detail.currentPriceCumulative")}</div>
                      <div className="ci-value">{formatAmount(cumulative.currentPricePaid, cumulative.currency)}</div>
                    </div>
                    <div className="sub-cumul-item">
                      <div className="ci-label">{t("detail.monthlyAverage")}</div>
                      <div className="ci-value">{formatAmount(cumulative.averageMonthly, cumulative.currency)}</div>
                    </div>
                    <div className="sub-cumul-item">
                      <div className="ci-label">{t("detail.duration")}</div>
                      <div className="ci-value">{formatDuration(cumulative.activeDays ?? cumulative.daysSinceStart)}</div>
                    </div>
                    <div className="sub-cumul-item" style={{ gridColumn: "1 / -1" }}>
                      <div className="ci-label">{t("detail.paymentCounts", { expected: cumulative.expectedCount, confirmed: cumulative.confirmedCount })}</div>
                      <div className="ci-value" style={{ fontSize: "0.9rem" }}>
                        {cumulative.confirmedByCurrency.length === 0
                          ? t("detail.noConfirmed")
                          : cumulative.confirmedByCurrency.map((c) => formatMoney(c.amount, c.currency)).join(" + ")}
                      </div>
                      <div className="ci-label" style={{ marginTop: 4 }}>
                        {t("detail.cumulativeNote")}
                        {cumulative.mixedCurrencies && ` · ${t("detail.mixedCurrencies")}`}
                      </div>
                    </div>
                  </div>
                ) : (
                  <span style={{ fontSize: "0.82rem", color: "var(--text-muted)" }}>{t("detail.noData")}</span>
                )}
              </div>

              <div className="sub-divider" />

              <div className="sub-detail-section">
                <h4>{t("history.title")}</h4>
                {detailLoading ? (
                  <Skeleton variant="rect" height={80} />
                ) : history.length === 0 ? (
                  <span style={{ fontSize: "0.82rem", color: "var(--text-muted)" }}>{t("history.empty")}</span>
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
                          <div className="sub-history-date">{t("history.effectiveOn", { date: formatDate(h.effectiveDate) })}</div>
                          {h.reason && <div className="sub-history-reason">{h.reason}</div>}
                          {h.note && <div className="sub-history-reason">{h.note}</div>}
                        </div>
                        <button
                          className="sub-note-del-btn"
                          onClick={() => void handleDeleteHistory(h.id)}
                          title={t("delete")}
                        >
                          <Icon name="x" size="sm" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="sub-divider" />

              <div className="sub-detail-section">
                <h4>{t("notes.title")}</h4>
                <div className="sub-notes-table">
                  <div className="sub-note-input-row">
                    <input
                      className="sub-note-input"
                      placeholder={t("notes.placeholder")}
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
                      {t("notes.add")}
                    </button>
                  </div>
                  {detailLoading ? (
                    <Skeleton variant="rect" height={60} />
                  ) : notes.length === 0 ? (
                    <div className="sub-note-empty">{t("notes.empty")}</div>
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
                                title={t("delete")}
                              >
                                <Icon name="x" size="sm" />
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
                  {selected.isActive ? EVENT_TYPE_LABELS.cancelled : EVENT_TYPE_LABELS.resumed}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  style={{ color: "var(--err)" }}
                  onClick={() => setDeleteOpen(true)}
                >
                  {t("delete")}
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
        title={t("form.addTitle")}
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAddOpen(false)} disabled={saving}>{t("cancel")}</Button>
            <Button variant="primary" onClick={() => void handleAdd()} disabled={saving}>
              {saving ? <Spinner size="sm" /> : t("save")}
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
        title={t("form.editTitle")}
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditOpen(false)} disabled={saving}>{t("cancel")}</Button>
            <Button variant="primary" onClick={() => void handleEdit()} disabled={saving}>
              {saving ? <Spinner size="sm" /> : t("save")}
            </Button>
          </>
        }
      >
        <SubscriptionForm form={form} onChange={setForm} error={formError} priceLocked />
      </Modal>

      {/* ── 히스토리 추가 모달 ───────────────────────── */}
      <Modal
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        title={t("history.addTitle")}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setHistoryOpen(false)} disabled={saving}>{t("cancel")}</Button>
            <Button variant="primary" onClick={() => void handleAddHistory()} disabled={saving}>
              {saving ? <Spinner size="sm" /> : t("save")}
            </Button>
          </>
        }
      >
        <div className="sub-form">
          {formError && <Alert variant="error">{formError}</Alert>}
          <FormField label={t("history.eventType")} required>
            <Select
              options={eventTypeOptions()}
              value={historyForm.eventType}
              onChange={(e) => setHistoryForm((p) => ({
                ...p,
                eventType: e.target.value as HistoryEventType,
              }))}
            />
          </FormField>
          <FormField label={t("history.effectiveDate")} required>
            <Input
              type="date"
              value={historyForm.effectiveDate}
              onChange={(e) => setHistoryForm((p) => ({ ...p, effectiveDate: e.target.value }))}
            />
          </FormField>
          {(historyForm.eventType === "price_change" || historyForm.eventType === "plan_change") && (
            <div className="sub-form-row">
              <FormField label={t("form.amount")} required>
                <Input
                  type="number"
                  min={0}
                  step={amountStep(historyForm.currency)}
                  value={historyForm.amount}
                  onChange={(e) => setHistoryForm((p) => ({ ...p, amount: e.target.value }))}
                />
              </FormField>
              <FormField label={t("form.currency")}>
                <Select
                  options={CURRENCY_OPTIONS}
                  value={historyForm.currency}
                  onChange={(e) => setHistoryForm((p) => ({ ...p, currency: e.target.value as Currency }))}
                />
              </FormField>
            </div>
          )}
          {historyForm.eventType === "price_change" && (
            <FormField label={t("history.reason")}>
              <Select
                options={priceChangeReasonOptions()}
                value={historyForm.reason}
                onChange={(e) => setHistoryForm((p) => ({ ...p, reason: e.target.value }))}
              />
            </FormField>
          )}
          <FormField label={t("history.note")}>
            <Textarea
              rows={2}
              value={historyForm.note}
              onChange={(e) => setHistoryForm((p) => ({ ...p, note: e.target.value }))}
              placeholder={t("history.notePlaceholder")}
            />
          </FormField>
        </div>
      </Modal>

      {/* ── 삭제 확인 모달 ───────────────────────────── */}
      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={t("deleteTitle")}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)} disabled={saving}>{t("cancel")}</Button>
            <Button
              variant="primary"
              style={{ background: "var(--err-solid)", borderColor: "var(--err-solid)", color: "var(--on-err)" }}
              onClick={() => void handleDelete()}
              disabled={saving}
            >
              {saving ? <Spinner size="sm" /> : t("delete")}
            </Button>
          </>
        }
      >
        <p style={{ color: "var(--text-muted)", margin: 0 }}>
          <strong style={{ color: "var(--text)" }}>{selected?.serviceName}</strong> {t("deleteBody")}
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
        title={t("import.title")}
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportOpen(false)} disabled={importLoading}>{t("close")}</Button>
            {importPreview && importPreview.rows.length > 0 && (
              <Button variant="primary" onClick={() => void handleImportCommit()} disabled={importLoading}>
                {importLoading ? <Spinner size="sm" /> : t("import.commit", { count: importPreview.rows.length })}
              </Button>
            )}
          </>
        }
      >
        <div className="sub-form">
          <p style={{ fontSize: "0.85rem", color: "var(--text-muted)", margin: "0 0 0.75rem" }}>
            {t("import.help")}<br />
            {t("import.requiredColumns")} <strong>{t("import.colService")}</strong>, <strong>{t("import.colAmount")}</strong>, <strong>{t("import.colDay")}</strong> (1~31)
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
            <Alert variant={importResult.startsWith(t("import.errorPrefix")) ? "error" : "success"}>
              {importResult}
            </Alert>
          )}

          {importPreview && !importLoading && (
            <>
              {importPreview.errors.length > 0 && (
                <div style={{ marginBottom: "0.75rem" }}>
                  <Alert variant="error">
                    {t("import.rowErrors", { count: importPreview.errors.length })}:&nbsp;
                    {importPreview.errors.slice(0, 3).map((e) => t("import.rowError", { row: e.row, message: e.message })).join(", ")}
                    {importPreview.errors.length > 3 ? ` ${t("import.andMore", { count: importPreview.errors.length - 3 })}` : ""}
                  </Alert>
                </div>
              )}
              {importPreview.rows.length > 0 ? (
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", fontSize: "0.8rem", borderCollapse: "collapse" }}>
                    <thead>
                      <tr style={{ borderBottom: "1px solid var(--border)" }}>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>{t("form.service")}</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "right", color: "var(--text-muted)" }}>{t("form.amount")}</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>{t("form.currency")}</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>{t("import.colCycle")}</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>{t("form.day")}</th>
                        <th style={{ padding: "0.3rem 0.5rem", textAlign: "left", color: "var(--text-muted)" }}>{t("import.colStart")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {importPreview.rows.slice(0, 10).map((row, i) => (
                        <tr key={i} style={{ borderBottom: "1px solid var(--border-subtle)" }}>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text)" }}>{row.serviceName}</td>
                          <td style={{ padding: "0.3rem 0.5rem", textAlign: "right", color: "var(--text)" }}>{row.currentAmount.toLocaleString()}</td>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text-muted)" }}>{row.currency}</td>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text-muted)" }}>{t(row.billingCycle === "monthly" ? "cycle.monthly" : "cycle.yearly")}</td>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text-muted)" }}>{t("dayOfMonth", { day: row.billingDay })}</td>
                          <td style={{ padding: "0.3rem 0.5rem", color: "var(--text-muted)" }}>{row.startedAt ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {importPreview.rows.length > 10 && (
                    <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: "0.5rem" }}>
                      {t("import.moreRows", { count: importPreview.rows.length - 10 })}
                    </p>
                  )}
                </div>
              ) : (
                <p style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>{t("import.nothing")}</p>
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

export function SubscriptionForm({
  form,
  onChange,
  error,
  priceLocked = false,
}: {
  form: FormState;
  onChange: (f: FormState) => void;
  error: string | null;
  /** 수정 창: 금액·통화는 보기만 (가격 이력으로 바꾼다) */
  priceLocked?: boolean;
}) {
  const set = (key: keyof FormState) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onChange({ ...form, [key]: e.target.value });

  return (
    <div className="sub-form">
      {error && <Alert variant="error">{error}</Alert>}
      <FormField label={t("form.service")} required>
        <Input
          value={form.serviceName}
          onChange={set("serviceName")}
          placeholder="Netflix, Spotify..."
        />
      </FormField>
      <div className="sub-form-row">
        <FormField label={t("form.amount")} required={!priceLocked}>
          <Input
            type="number"
            min={0}
            step={amountStep(form.currency)}
            disabled={priceLocked}
            value={form.currentAmount}
            onChange={set("currentAmount")}
          />
        </FormField>
        <FormField label={t("form.currency")}>
          <Select
            options={CURRENCY_OPTIONS}
            disabled={priceLocked}
            value={form.currency}
            onChange={(e) => onChange({ ...form, currency: e.target.value as Currency })}
          />
        </FormField>
      </div>
      {priceLocked && <p className="fs-field-help">{t("form.priceLocked")}</p>}
      <div className="sub-form-row">
        <FormField label={t("form.cycle")}>
          <Select
            options={billingCycleOptions()}
            value={form.billingCycle}
            onChange={(e) => onChange({ ...form, billingCycle: e.target.value as BillingCycle })}
          />
        </FormField>
        <FormField label={t("form.day")} required>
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
      <FormField label={t("form.startedAt")} required>
        <Input
          type="date"
          value={form.startedAt}
          onChange={set("startedAt")}
        />
      </FormField>
      <FormField label={t("form.timezone")} helpText={t("form.timezoneHelp")}>
        <Select
          options={timezoneOptions(form.billingTimezone)}
          value={form.billingTimezone}
          onChange={(e) => onChange({ ...form, billingTimezone: e.target.value })}
        />
      </FormField>
      <FormField label={t("form.category")}>
        <Input
          value={form.category}
          onChange={set("category")}
          placeholder={t("form.categoryPlaceholder")}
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
