import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "./ledger.css";

import {
  Alert,
  Button,
  DataTable,
  EmptyState,
  Icon,
  Modal,
  Select,
  Skeleton,
  Spinner,
} from "@fieldstack/controls";
import type { TableColumn } from "@fieldstack/controls";
// apiCall: JSON 파싱·토큰 갱신 포함. apiFetch: raw Response 반환 (파일 다운로드용)
import { apiCall, apiErrorText, apiFetch as apiFetchRaw } from "../../../apps/web/src/lib/apiFetch";
import { translatedLabels } from "../../../apps/web/src/i18n/moduleT";
import { registerModuleLocale } from "../../../apps/web/src/i18n/registerModuleLocale";
import {
  amountStep,
  currentMonthString,
  effectiveCurrency,
  formatDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  todayString,
  useDisplayPrefs,
} from "../../../apps/web/src/lib/displayPrefs";

import { categoriesFor, categoryAfterTypeChange, optionalFields } from "./entryRequest";
import { t } from "./i18n";
import { canGoNext, FETCH_SIZE, fetchAll } from "./monthEntries";
import koLocale from "./locales/ko.json";
import enLocale from "./locales/en.json";

// 모듈 로케일을 i18next에 등록 (중복 등록 방지는 registerModuleLocale 내부에서 처리)
registerModuleLocale("ledger", koLocale, enLocale);

// ── 공유 타입 ─────────────────────────────────────────────────

type EntryType = "income" | "expense";
type CategoryType = "income" | "expense" | "both";
type PaymentMethodType = "cash" | "credit_card" | "debit_card" | "transfer" | "other";

interface LedgerCategory {
  id: string;
  userId: string;
  name: string;
  type: CategoryType;
  color: string | null;
  icon: string | null;
  isDefault: boolean;
  budgetLimit: number | null;
  createdAt: string;
}

interface LedgerPaymentMethod {
  id: string;
  userId: string;
  name: string;
  type: PaymentMethodType;
  isDefault: boolean;
  createdAt: string;
}

interface LedgerEntry {
  id: string;
  userId: string;
  date: string;
  amount: number;
  type: EntryType;
  categoryId: string | null;
  categoryName: string | null;
  description: string;
  paymentMethodId: string | null;
  paymentMethodName: string | null;
  notes: string | null;
  tags: string[];
  receiptPath: string | null;
  /** 원래 통화 (단계 14 전 거래는 그 사용자의 표시 통화로 채움) */
  currency: string;
  /** 다른 모듈 결제와 연결 (예: 'subscription:<id>:<예정일>') */
  sourceKey: string | null;
  /** CSV 가져오기 줄 지문 */
  importKey: string | null;
  /** 실제 청구된 금액 (해외 결제 — 카드사 환율·수수료 포함, 보통 표시 통화) */
  settledAmount: number | null;
  settledCurrency: string | null;
  /** 표시 통화와 다르면 표시 통화 값 — settled: 실제 청구 금액 그대로 / rate·settled-rate: 거래일 기준 환율 환산 */
  converted?: { amount: number; currency: string; kind?: "settled" | "rate" | "settled-rate"; rate: number; rateDate: string; source: string } | null;
  createdAt: string;
  updatedAt: string;
}

interface CategoryStat {
  categoryId: string | null;
  categoryName: string | null;
  type: EntryType;
  total: number;
  count: number;
}

interface LedgerSummary {
  year: number;
  month: number;
  totalIncome: number;
  totalExpense: number;
  balance: number;
  entryCount: number;
  byCategory: CategoryStat[];
  /** 합계 통화 (표시 통화) */
  currency: string;
  byCurrency: { currency: string; income: number; expense: number; count: number }[];
  conversions: { from: string; to: string; count: number; minRate: number; maxRate: number; fromDate: string; toDate: string; source: string }[];
  /** 실제 청구 금액을 그대로 쓴 거래 (원통화별) */
  settled?: { from: string; to: string; count: number; original: number; amount: number }[];
  unconverted: { currency: string; income: number; expense: number; count: number }[];
  /** 가장 늦은 거래 날짜 */
  latestDate: string | null;
}

// DataTable row 타입 (Record<string, unknown> 충족)
type EntryRow = LedgerEntry & Record<string, unknown>;

// ── API 헬퍼 ─────────────────────────────────────────────────
// apiCall: 토큰 갱신·세션 만료·JSON 파싱을 @fieldstack/core/browser에서 처리

const apiFetch = apiCall;

// ── 차트 컬러 팔레트 ──────────────────────────────────────────

const CHART_COLORS = [
  "#6366f1", "#f59e0b", "#10b981", "#ef4444", "#3b82f6",
  "#8b5cf6", "#ec4899", "#14b8a6", "#f97316", "#84cc16",
];

// ── 금액 포맷 ─────────────────────────────────────────────────
// 거래마다 원래 통화가 있다 (단계 14). 목록은 원통화로 보이고, 표시 통화와 다르면 거래일 환율 환산값을 함께 보인다.
// 합계는 서버가 표시 통화로 환산해 준다.

const CURRENCIES = ["KRW", "USD", "EUR", "JPY", "GBP"];

function formatAmount(amount: number, type: EntryType, currency?: string): string {
  const sign = type === "income" ? "+" : "-";
  return `${sign}${formatMoney(amount, currency)}`;
}

/** 목록·상세의 표시 통화 값: 실제 청구 금액이면 "실제 청구 ₩62,310", 환산값이면 "≈ ₩61,800" */
function convertedLabel(c: NonNullable<LedgerEntry["converted"]>): string {
  return c.kind === "settled" ? t("detail.settled", { amount: formatMoney(c.amount, c.currency) }) : `≈ ${formatMoney(c.amount, c.currency)}`;
}

function isSubscriptionLink(e: Pick<LedgerEntry, "sourceKey">): boolean {
  return !!e.sourceKey && e.sourceKey.startsWith("subscription:");
}

function formatCurrency(value: number): string {
  return formatMoney(value);
}

// ── 현재 연/월 (개인 설정 시간대 기준) ─────────────────────────

function getCurrentYearMonth() {
  const [y, m] = currentMonthString().split("-");
  return { year: Number(y), month: Number(m) };
}

// ── 항목 폼 ──────────────────────────────────────────────────

interface EntryFormData {
  date: string;
  amount: string;
  type: EntryType;
  categoryId: string;
  description: string;
  paymentMethodId: string;
  notes: string;
  currency: string;
  /** 실제 청구된 금액 (표시 통화, 원통화가 표시 통화와 다를 때만 칸이 보임) */
  settled: string;
}

function emptyForm(): EntryFormData {
  // 개인 설정 시간대의 오늘 (예전: UTC 날짜라 한국 오전 9시 전에는 어제로 들어갔음)
  const today = todayString();
  return { date: today, amount: "", type: "expense", categoryId: "", description: "", paymentMethodId: "", notes: "", currency: effectiveCurrency(), settled: "" };
}

function entryToForm(entry: LedgerEntry): EntryFormData {
  return {
    date: entry.date,
    amount: String(entry.amount),
    type: entry.type,
    categoryId: entry.categoryId ?? "",
    description: entry.description,
    paymentMethodId: entry.paymentMethodId ?? "",
    notes: entry.notes ?? "",
    currency: entry.currency ?? effectiveCurrency(),
    settled: entry.settledAmount != null && entry.settledCurrency === effectiveCurrency() ? String(entry.settledAmount) : "",
  };
}

interface EntryModalProps {
  editing: LedgerEntry | null;
  categories: LedgerCategory[];
  paymentMethods: LedgerPaymentMethod[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}

/** 시험에서 그려 보려고 내보냄 (apps/web/test/amountInputs.test.tsx) */
export function EntryModal({ editing, categories, paymentMethods, onClose, onSaved }: EntryModalProps) {
  const [form, setForm] = useState<EntryFormData>(() => editing ? entryToForm(editing) : emptyForm());
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const set = (field: keyof EntryFormData, value: string) =>
    setForm((prev) => ({ ...prev, [field]: value }));

  const setType = (type: EntryType) =>
    setForm((prev) => ({ ...prev, type, categoryId: categoryAfterTypeChange(categories, type, prev.categoryId) }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const amount = parseFloat(form.amount);
    if (!form.date || isNaN(amount) || amount <= 0) {
      setFormError(t("form.dateAmountInvalid"));
      return;
    }
    if (!form.description.trim()) {
      setFormError(t("form.needDescription"));
      return;
    }
    const displayCur = effectiveCurrency();
    const foreign = form.currency !== displayCur;
    const settled = form.settled.trim() === "" ? null : parseFloat(form.settled);
    if (foreign && settled !== null && (isNaN(settled) || settled <= 0)) {
      setFormError(t("form.settledInvalid"));
      return;
    }
    // 실제 청구 금액: 원통화가 표시 통화와 다를 때만. 비우면 지움(수정) — 다른 통화로 적힌 기존 값은 건드리지 않음
    const keepOther = !!editing && editing.settledAmount != null && editing.settledCurrency !== displayCur && settled === null;
    const settledBody = !foreign || keepOther
      ? {}
      : settled !== null
        ? { settledAmount: settled, settledCurrency: displayCur }
        : editing ? { settledAmount: null } : {};

    const body = {
      date: form.date,
      amount,
      type: form.type,
      description: form.description.trim(),
      ...optionalFields(form, !!editing),
      currency: form.currency,
      ...settledBody,
    };

    setSaving(true);
    try {
      if (editing) {
        await apiFetch(`/api/ledger/entries/${editing.id}`, { method: "PUT", body: JSON.stringify(body) });
      } else {
        await apiFetch("/api/ledger/entries", { method: "POST", body: JSON.stringify(body) });
      }
      await onSaved();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const filteredCategories = categoriesFor(categories, form.type);

  return (
    <Modal open onClose={onClose} title={editing ? t("form.editTitle") : t("form.addTitle")} size="md">
      <form className="ledger-entry-form" onSubmit={(e) => { void handleSubmit(e); }}>
        {formError && (
          <Alert variant="error" onClose={() => setFormError(null)}>
            {formError}
          </Alert>
        )}

        <div className="ledger-type-toggle">
          <button type="button" className={`ledger-type-btn ${form.type === "income" ? "active income" : ""}`}
            onClick={() => setType("income")}>{t("entry.income")}</button>
          <button type="button" className={`ledger-type-btn ${form.type === "expense" ? "active expense" : ""}`}
            onClick={() => setType("expense")}>{t("entry.expense")}</button>
        </div>

        <div className="ledger-form-field">
          <label className="ledger-form-label" htmlFor="entry-date">{t("form.dateRequired")}</label>
          <input id="entry-date" type="date" className="ledger-form-input"
            value={form.date} onChange={(e) => set("date", e.target.value)} required />
        </div>

        <div className="ledger-form-field">
          <label className="ledger-form-label" htmlFor="entry-amount">{t("form.amountRequired")}</label>
          <div className="ledger-amount-row">
            <input id="entry-amount" type="number" className="ledger-form-input"
              placeholder="0" min={amountStep(form.currency)} step={amountStep(form.currency)}
              value={form.amount} onChange={(e) => set("amount", e.target.value)} required />
            <select aria-label={t("form.currency")} className="ledger-form-input ledger-currency-select"
              value={form.currency} onChange={(e) => set("currency", e.target.value)}>
              {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          {editing && isSubscriptionLink(editing) && (
            <p className="ledger-form-hint">{t("form.subscriptionLinkedHint")}</p>
          )}
        </div>

        {form.currency !== effectiveCurrency() && (
          <div className="ledger-form-field">
            <label className="ledger-form-label" htmlFor="entry-settled">{t("form.settledLabel", { currency: effectiveCurrency() })}</label>
            <input id="entry-settled" type="number" className="ledger-form-input"
              placeholder={t("form.settledPlaceholder")}
              min={amountStep(effectiveCurrency())} step={amountStep(effectiveCurrency())}
              value={form.settled} onChange={(e) => set("settled", e.target.value)} />
            <p className="ledger-form-hint">
              {t("form.settledHelp")}
              {editing && editing.settledAmount != null && editing.settledCurrency !== effectiveCurrency() && editing.settledCurrency
                ? ` ${t("form.settledSaved", { amount: formatMoney(editing.settledAmount, editing.settledCurrency) })}`
                : ""}
            </p>
          </div>
        )}

        <div className="ledger-form-field">
          <label className="ledger-form-label" htmlFor="entry-desc">{t("form.descriptionRequired")}</label>
          <input id="entry-desc" type="text" className="ledger-form-input"
            placeholder={t("form.descriptionPlaceholder")} maxLength={200}
            value={form.description} onChange={(e) => set("description", e.target.value)} required />
        </div>

        <div className="ledger-form-field">
          <label className="ledger-form-label" htmlFor="entry-category">{t("entry.category")}</label>
          <Select
            id="entry-category"
            value={form.categoryId}
            onChange={(e) => set("categoryId", e.target.value)}
            options={[
              { value: "", label: t("entry.noCategory") },
              ...filteredCategories.map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
        </div>

        <div className="ledger-form-field">
          <label className="ledger-form-label" htmlFor="entry-payment">
            {form.type === "expense" ? t("form.paidWith") : t("form.receivedVia")}
          </label>
          <Select
            id="entry-payment"
            value={form.paymentMethodId}
            onChange={(e) => set("paymentMethodId", e.target.value)}
            options={[
              { value: "", label: t("form.unset") },
              ...paymentMethods.map((m) => ({ value: m.id, label: m.name })),
            ]}
          />
        </div>

        <div className="ledger-form-field">
          <label className="ledger-form-label" htmlFor="entry-notes">{t("entry.notes")}</label>
          <textarea id="entry-notes" className="ledger-form-input ledger-form-textarea"
            placeholder={t("form.notesPlaceholder")} maxLength={1000} rows={2}
            value={form.notes} onChange={(e) => set("notes", e.target.value)} />
        </div>

        <div className="ledger-form-actions">
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>{t("actions.cancel")}</Button>
          <Button type="submit" variant="primary" loading={saving}>
            {editing ? t("actions.save") : t("actions.add")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

// ── 카테고리·결제수단 관리 모달 ──────────────────────────────────

type ManageTab = "categories" | "paymentMethods";

const CATEGORY_TYPE_LABELS: Record<string, string> = translatedLabels(t, "categoryType", ["income", "expense", "both"]);

const PAYMENT_TYPE_LABELS: Record<string, string> = translatedLabels(t, "paymentType", ["cash", "credit_card", "debit_card", "transfer", "other"]);

interface ManageModalProps {
  categories: LedgerCategory[];
  paymentMethods: LedgerPaymentMethod[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}

function ManageModal({ categories, paymentMethods, onClose, onChanged }: ManageModalProps) {
  const [tab, setTab] = useState<ManageTab>("categories");

  // ── 카테고리 추가 폼 ──
  const [catName, setCatName] = useState("");
  const [catType, setCatType] = useState<"income" | "expense" | "both">("expense");
  const [catColor, setCatColor] = useState("");
  const [catBudget, setCatBudget] = useState("");
  const [catSaving, setCatSaving] = useState(false);
  const [catError, setCatError] = useState<string | null>(null);
  const [deletingCatId, setDeletingCatId] = useState<string | null>(null);

  // 카테고리 인라인 편집 상태
  const [editingCatId, setEditingCatId] = useState<string | null>(null);
  const [editCatName, setEditCatName] = useState("");
  const [editCatType, setEditCatType] = useState<"income" | "expense" | "both">("expense");
  const [editCatColor, setEditCatColor] = useState("");
  const [editCatBudget, setEditCatBudget] = useState("");
  const [savingCatId, setSavingCatId] = useState<string | null>(null);

  const startEditCat = (cat: LedgerCategory) => {
    setEditingCatId(cat.id);
    setEditCatName(cat.name);
    setEditCatType(cat.type);
    setEditCatColor(cat.color ?? "#6b7280");
    setEditCatBudget(cat.budgetLimit != null ? String(cat.budgetLimit) : "");
  };

  const handleUpdateCategory = async (id: string) => {
    if (!editCatName.trim()) return;
    setSavingCatId(id);
    try {
      const budgetLimit = editCatBudget.trim() ? parseFloat(editCatBudget) : null;
      await apiCall(`/api/ledger/categories/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: editCatName.trim(), type: editCatType, color: editCatColor, budgetLimit }),
      });
      setEditingCatId(null);
      await onChanged();
    } catch (err) {
      setCatError((err as Error).message);
    } finally {
      setSavingCatId(null);
    }
  };

  const handleAddCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!catName.trim()) { setCatError(t("manage.needName")); return; }
    setCatSaving(true);
    setCatError(null);
    try {
      const budgetLimit = catBudget.trim() ? parseFloat(catBudget) : undefined;
      await apiCall("/api/ledger/categories", {
        method: "POST",
        body: JSON.stringify({ name: catName.trim(), type: catType, color: catColor || undefined, budgetLimit }),
      });
      setCatName("");
      setCatColor("");
      setCatBudget("");
      await onChanged();
    } catch (err) {
      setCatError((err as Error).message);
    } finally {
      setCatSaving(false);
    }
  };

  const handleDeleteCategory = async (id: string) => {
    setDeletingCatId(id);
    try {
      await apiCall(`/api/ledger/categories/${id}`, { method: "DELETE" });
      await onChanged();
    } catch (err) {
      setCatError((err as Error).message);
    } finally {
      setDeletingCatId(null);
    }
  };

  // ── 수단 추가 폼 ──
  const [pmName, setPmName] = useState("");
  const [pmType, setPmType] = useState<"cash" | "credit_card" | "debit_card" | "transfer" | "other">("credit_card");
  const [pmSaving, setPmSaving] = useState(false);
  const [pmError, setPmError] = useState<string | null>(null);
  const [deletingPmId, setDeletingPmId] = useState<string | null>(null);

  // 수단 인라인 편집 상태
  const [editingPmId, setEditingPmId] = useState<string | null>(null);
  const [editPmName, setEditPmName] = useState("");
  const [editPmType, setEditPmType] = useState<"cash" | "credit_card" | "debit_card" | "transfer" | "other">("credit_card");
  const [savingPmId, setSavingPmId] = useState<string | null>(null);

  const startEditPm = (pm: LedgerPaymentMethod) => {
    setEditingPmId(pm.id);
    setEditPmName(pm.name);
    setEditPmType(pm.type);
  };

  const handleUpdatePaymentMethod = async (id: string) => {
    if (!editPmName.trim()) return;
    setSavingPmId(id);
    try {
      await apiCall(`/api/ledger/payment-methods/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ name: editPmName.trim(), type: editPmType }),
      });
      setEditingPmId(null);
      await onChanged();
    } catch (err) {
      setPmError((err as Error).message);
    } finally {
      setSavingPmId(null);
    }
  };

  const handleAddPaymentMethod = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pmName.trim()) { setPmError(t("manage.needName")); return; }
    setPmSaving(true);
    setPmError(null);
    try {
      await apiCall("/api/ledger/payment-methods", {
        method: "POST",
        body: JSON.stringify({ name: pmName.trim(), type: pmType }),
      });
      setPmName("");
      await onChanged();
    } catch (err) {
      setPmError((err as Error).message);
    } finally {
      setPmSaving(false);
    }
  };

  const handleDeletePaymentMethod = async (id: string) => {
    setDeletingPmId(id);
    try {
      await apiCall(`/api/ledger/payment-methods/${id}`, { method: "DELETE" });
      await onChanged();
    } catch (err) {
      setPmError((err as Error).message);
    } finally {
      setDeletingPmId(null);
    }
  };

  return (
    <Modal open onClose={onClose} title={t("manage.title")} size="md">
      {/* 탭 */}
      <div className="manage-tabs">
        <button
          type="button"
          className={`manage-tab ${tab === "categories" ? "active" : ""}`}
          onClick={() => setTab("categories")}
        >
          {t("entry.category")}
        </button>
        <button
          type="button"
          className={`manage-tab ${tab === "paymentMethods" ? "active" : ""}`}
          onClick={() => setTab("paymentMethods")}
        >
          {t("manage.methods")}
        </button>
      </div>

      {/* 카테고리 탭 */}
      {tab === "categories" && (
        <div className="manage-section">
          <form className="manage-add-form" onSubmit={(e) => { void handleAddCategory(e); }}>
            {catError && (
              <Alert variant="error" onClose={() => setCatError(null)}>{catError}</Alert>
            )}
            <input
              type="text"
              className="manage-name-input"
              placeholder={t("manage.categoryName")}
              maxLength={50}
              value={catName}
              onChange={(e) => setCatName(e.target.value)}
            />
            <div className="manage-add-row">
              <Select
                value={catType}
                onChange={(e) => setCatType(e.target.value as typeof catType)}
                options={[
                  { value: "expense", label: t("entry.expense") },
                  { value: "income", label: t("entry.income") },
                  { value: "both", label: CATEGORY_TYPE_LABELS.both },
                ]}
              />
              <input
                type="color"
                className="manage-color-input"
                title={t("manage.pickColor")}
                value={catColor || "#6b7280"}
                onChange={(e) => setCatColor(e.target.value)}
              />
              <Button type="submit" variant="primary" size="sm" loading={catSaving} disabled={catSaving}>
                {t("actions.add")}
              </Button>
            </div>
            <input
              type="number"
              className="manage-budget-input"
              placeholder={t("manage.budgetPlaceholder")}
              min="1" step="1"
              value={catBudget}
              onChange={(e) => setCatBudget(e.target.value)}
            />
          </form>

          <ul className="manage-list">
            {categories.length === 0 && (
              <li className="manage-empty">{t("manage.noCategories")}</li>
            )}
            {categories.map((cat) =>
              editingCatId === cat.id ? (
                /* 편집 모드 */
                <li key={cat.id} className="manage-item manage-item-editing">
                  <input
                    type="color"
                    className="manage-color-input"
                    value={editCatColor}
                    onChange={(e) => setEditCatColor(e.target.value)}
                  />
                  <input
                    type="text"
                    className="manage-name-input manage-edit-name"
                    maxLength={50}
                    value={editCatName}
                    onChange={(e) => setEditCatName(e.target.value)}
                    autoFocus
                  />
                  <Select
                    value={editCatType}
                    onChange={(e) => setEditCatType(e.target.value as typeof editCatType)}
                    options={[
                      { value: "expense", label: t("entry.expense") },
                      { value: "income", label: t("entry.income") },
                      { value: "both", label: CATEGORY_TYPE_LABELS.both },
                    ]}
                  />
                  <input
                    type="number"
                    className="manage-budget-input"
                    placeholder={t("manage.budgetShort")}
                    min="1" step="1"
                    value={editCatBudget}
                    onChange={(e) => setEditCatBudget(e.target.value)}
                  />
                  <div className="manage-edit-actions">
                    <Button
                      type="button" variant="primary" size="sm"
                      loading={savingCatId === cat.id}
                      disabled={!editCatName.trim() || savingCatId === cat.id}
                      onClick={() => { void handleUpdateCategory(cat.id); }}
                    >
                      {t("actions.save")}
                    </Button>
                    <button
                      type="button" className="manage-delete-btn"
                      onClick={() => setEditingCatId(null)}
                    >
                      {t("actions.cancel")}
                    </button>
                  </div>
                </li>
              ) : (
                /* 일반 모드 */
                <li key={cat.id} className="manage-item">
                  <span
                    className="manage-item-dot"
                    style={{ background: cat.color ?? "var(--border-strong)" }}
                  />
                  <span className="manage-item-name">{cat.name}</span>
                  <span className="manage-item-badge">{CATEGORY_TYPE_LABELS[cat.type]}</span>
                  <button
                    type="button" className="manage-edit-btn"
                    onClick={() => startEditCat(cat)}
                  >
                    {t("actions.edit")}
                  </button>
                  <button
                    type="button" className="manage-delete-btn"
                    disabled={deletingCatId === cat.id}
                    onClick={() => { void handleDeleteCategory(cat.id); }}
                  >
                    {deletingCatId === cat.id ? "…" : t("actions.delete")}
                  </button>
                </li>
              )
            )}
          </ul>
        </div>
      )}

      {/* 수단 탭 */}
      {tab === "paymentMethods" && (
        <div className="manage-section">
          <form className="manage-add-form" onSubmit={(e) => { void handleAddPaymentMethod(e); }}>
            {pmError && (
              <Alert variant="error" onClose={() => setPmError(null)}>{pmError}</Alert>
            )}
            <input
              type="text"
              className="manage-name-input"
              placeholder={t("manage.methodName")}
              maxLength={50}
              value={pmName}
              onChange={(e) => setPmName(e.target.value)}
            />
            <div className="manage-add-row">
              <Select
                value={pmType}
                onChange={(e) => setPmType(e.target.value as typeof pmType)}
                options={[
                  { value: "credit_card", label: PAYMENT_TYPE_LABELS.credit_card },
                  { value: "debit_card", label: PAYMENT_TYPE_LABELS.debit_card },
                  { value: "cash", label: PAYMENT_TYPE_LABELS.cash },
                  { value: "transfer", label: PAYMENT_TYPE_LABELS.transfer },
                  { value: "other", label: PAYMENT_TYPE_LABELS.other },
                ]}
              />
              <Button type="submit" variant="primary" size="sm" loading={pmSaving} disabled={pmSaving}>
                {t("actions.add")}
              </Button>
            </div>
          </form>

          <ul className="manage-list">
            {paymentMethods.length === 0 && (
              <li className="manage-empty">{t("manage.noMethods")}</li>
            )}
            {paymentMethods.map((pm) =>
              editingPmId === pm.id ? (
                /* 편집 모드 */
                <li key={pm.id} className="manage-item manage-item-editing">
                  <input
                    type="text"
                    className="manage-name-input manage-edit-name"
                    maxLength={50}
                    value={editPmName}
                    onChange={(e) => setEditPmName(e.target.value)}
                    autoFocus
                  />
                  <Select
                    value={editPmType}
                    onChange={(e) => setEditPmType(e.target.value as typeof editPmType)}
                    options={[
                      { value: "credit_card", label: PAYMENT_TYPE_LABELS.credit_card },
                      { value: "debit_card", label: PAYMENT_TYPE_LABELS.debit_card },
                      { value: "cash", label: PAYMENT_TYPE_LABELS.cash },
                      { value: "transfer", label: PAYMENT_TYPE_LABELS.transfer },
                      { value: "other", label: PAYMENT_TYPE_LABELS.other },
                    ]}
                  />
                  <div className="manage-edit-actions">
                    <Button
                      type="button" variant="primary" size="sm"
                      loading={savingPmId === pm.id}
                      disabled={!editPmName.trim() || savingPmId === pm.id}
                      onClick={() => { void handleUpdatePaymentMethod(pm.id); }}
                    >
                      {t("actions.save")}
                    </Button>
                    <button
                      type="button" className="manage-delete-btn"
                      onClick={() => setEditingPmId(null)}
                    >
                      {t("actions.cancel")}
                    </button>
                  </div>
                </li>
              ) : (
                /* 일반 모드 */
                <li key={pm.id} className="manage-item">
                  <span className="manage-item-name">{pm.name}</span>
                  <span className="manage-item-badge">{PAYMENT_TYPE_LABELS[pm.type]}</span>
                  <button
                    type="button" className="manage-edit-btn"
                    onClick={() => startEditPm(pm)}
                  >
                    {t("actions.edit")}
                  </button>
                  <button
                    type="button" className="manage-delete-btn"
                    disabled={deletingPmId === pm.id}
                    onClick={() => { void handleDeletePaymentMethod(pm.id); }}
                  >
                    {deletingPmId === pm.id ? "…" : t("actions.delete")}
                  </button>
                </li>
              )
            )}
          </ul>
        </div>
      )}
    </Modal>
  );
}

// ── 요약 카드 ─────────────────────────────────────────────────

interface SummaryCardsProps {
  summary: LedgerSummary | null;
  loading: boolean;
}

function SummaryCards({ summary, loading }: SummaryCardsProps) {
  if (loading) {
    return (
      <div className="ledger-summary-row">
        {[0, 1, 2].map((i) => (
          <div key={i} className="ledger-summary-card">
            <Skeleton variant="text" lines={2} />
          </div>
        ))}
      </div>
    );
  }
  const income = summary?.totalIncome ?? 0;
  const expense = summary?.totalExpense ?? 0;
  const balance = summary?.balance ?? 0;
  const cur = summary?.currency;
  const conversions = summary?.conversions ?? [];
  const unconverted = summary?.unconverted ?? [];
  const settledStats = summary?.settled ?? [];
  const rate = (n: number) => formatNumber(Math.round(n * 100) / 100);
  return (
    <>
      <div className="ledger-summary-row">
        <div className="ledger-summary-card income">
          <p className="ledger-summary-label">{t("entry.income")}</p>
          <p className="ledger-summary-value">{formatMoney(income, cur)}</p>
        </div>
        <div className="ledger-summary-card expense">
          <p className="ledger-summary-label">{t("entry.expense")}</p>
          <p className="ledger-summary-value">{formatMoney(expense, cur)}</p>
        </div>
        <div className={`ledger-summary-card balance ${balance >= 0 ? "positive" : "negative"}`}>
          <p className="ledger-summary-label">{t("summary.balance")}</p>
          <p className="ledger-summary-value">{balance >= 0 ? "+" : ""}{formatMoney(balance, cur)}</p>
        </div>
      </div>
      {(conversions.length > 0 || unconverted.length > 0 || settledStats.length > 0) && (
        <div className="ledger-fx-note">
          {settledStats.map((s) => (
            <span key={`settled-${s.from}`}>
              {t("summary.settledNote", { from: s.from, count: s.count, original: formatMoney(s.original, s.from), amount: formatMoney(s.amount, s.to) })}
            </span>
          ))}
          {conversions.map((c) => (
            <span key={c.from}>
              {t("summary.convertedNote", { from: c.from, count: c.count, to: c.to, rate: `${rate(c.minRate)}${c.maxRate !== c.minRate ? `~${rate(c.maxRate)}` : ""}`, date: `${c.fromDate}${c.toDate !== c.fromDate ? `~${c.toDate}` : ""}` })}
            </span>
          ))}
          {unconverted.map((u) => (
            <span key={u.currency} className="warn">
              {t("summary.unconvertedNote", { currency: u.currency, count: u.count })}{" "}
              ({t("summary.unconvertedExpense", { amount: formatMoney(u.expense, u.currency) })}{u.income ? ` · ${t("summary.unconvertedIncome", { amount: formatMoney(u.income, u.currency) })}` : ""})
            </span>
          ))}
        </div>
      )}
    </>
  );
}

// ── 도넛 차트 (SVG) ───────────────────────────────────────────

interface DonutSlice {
  label: string;
  value: number;
  color: string;
}

/** 도넛 호 SVG path 문자열을 생성한다. */
function buildArcPath(
  cx: number, cy: number,
  rOuter: number, rInner: number,
  startAngle: number, endAngle: number,
): string {
  const cos = Math.cos, sin = Math.sin;
  const x1 = cx + rOuter * cos(startAngle), y1 = cy + rOuter * sin(startAngle);
  const x2 = cx + rOuter * cos(endAngle),   y2 = cy + rOuter * sin(endAngle);
  const ix1 = cx + rInner * cos(endAngle),  iy1 = cy + rInner * sin(endAngle);
  const ix2 = cx + rInner * cos(startAngle),iy2 = cy + rInner * sin(startAngle);
  const large = endAngle - startAngle > Math.PI ? 1 : 0;
  return [
    `M ${x1} ${y1}`,
    `A ${rOuter} ${rOuter} 0 ${large} 1 ${x2} ${y2}`,
    `L ${ix1} ${iy1}`,
    `A ${rInner} ${rInner} 0 ${large} 0 ${ix2} ${iy2}`,
    "Z",
  ].join(" ");
}

interface DonutChartProps {
  slices: DonutSlice[];
  total: number;
  centerLabel: string;
}

function DonutChart({ slices, total, centerLabel }: DonutChartProps) {
  const cx = 90, cy = 90, rOuter = 78, rInner = 50;

  if (slices.length === 0 || total === 0) {
    return (
      <div className="ledger-donut-empty">{t("chart.noData")}</div>
    );
  }

  // 단일 항목: 완전한 원
  if (slices.length === 1) {
    return (
      <svg width="180" height="180" viewBox="0 0 180 180" className="ledger-donut-svg" aria-hidden="true">
        <circle cx={cx} cy={cy} r={rOuter} fill={slices[0].color} />
        <circle cx={cx} cy={cy} r={rInner} fill="var(--bg-surface)" />
        <text x={cx} y={cy - 8} textAnchor="middle" className="ledger-donut-center-label">{centerLabel}</text>
        <text x={cx} y={cy + 14} textAnchor="middle" className="ledger-donut-center-value">{formatCurrency(total)}</text>
      </svg>
    );
  }

  let angle = -Math.PI / 2; // 12시 방향에서 시작
  const paths = slices.map((slice, i) => {
    const sweep = (slice.value / total) * 2 * Math.PI;
    const endAngle = angle + sweep;
    const d = buildArcPath(cx, cy, rOuter, rInner, angle, endAngle);
    angle = endAngle;
    return { d, color: slice.color, key: i };
  });

  return (
    <svg width="180" height="180" viewBox="0 0 180 180" className="ledger-donut-svg" aria-hidden="true">
      {paths.map((p) => (
        <path key={p.key} d={p.d} fill={p.color} stroke="var(--bg-surface)" strokeWidth="2" />
      ))}
      <text x={cx} y={cy - 8} textAnchor="middle" className="ledger-donut-center-label">{centerLabel}</text>
      <text x={cx} y={cy + 14} textAnchor="middle" className="ledger-donut-center-value">{formatCurrency(total)}</text>
    </svg>
  );
}

// ── 카테고리 범례 ─────────────────────────────────────────────

interface CategoryLegendProps {
  slices: DonutSlice[];
  total: number;
}

function CategoryLegend({ slices, total }: CategoryLegendProps) {
  return (
    <ul className="ledger-legend-list">
      {slices.map((s, i) => {
        const pct = total > 0 ? Math.round((s.value / total) * 100) : 0;
        return (
          <li key={i} className="ledger-legend-item">
            <span className="ledger-legend-dot" style={{ background: s.color }} />
            <span className="ledger-legend-name">{s.label}</span>
            <span className="ledger-legend-pct">{pct}%</span>
            <span className="ledger-legend-amount">{formatCurrency(s.value)}</span>
          </li>
        );
      })}
    </ul>
  );
}

// ── 차트 뷰 ──────────────────────────────────────────────────

interface ChartViewProps {
  summary: LedgerSummary | null;
  loading: boolean;
  categories: LedgerCategory[];
}

function ChartView({ summary, loading, categories }: ChartViewProps) {
  if (loading) {
    return (
      <div className="ledger-chart-view">
        <Skeleton variant="rect" height={300} />
      </div>
    );
  }
  if (!summary || summary.entryCount === 0) {
    return (
      <div className="ledger-chart-view">
        <EmptyState title={t("chart.noData")} description={t("chart.noDataMonth")} />
      </div>
    );
  }

  const maxAmount = Math.max(summary.totalIncome, summary.totalExpense, 1);
  const incomeWidth = (summary.totalIncome / maxAmount) * 100;
  const expenseWidth = (summary.totalExpense / maxAmount) * 100;

  const expenseStats = summary.byCategory.filter((s) => s.type === "expense");
  const incomeStats  = summary.byCategory.filter((s) => s.type === "income");

  const expenseSlices: DonutSlice[] = expenseStats.map((s, i) => ({
    label: s.categoryName ?? t("chart.uncategorized"),
    value: s.total,
    color: CHART_COLORS[i % CHART_COLORS.length],
  }));

  const incomeSlices: DonutSlice[] = incomeStats.map((s, i) => ({
    label: s.categoryName ?? t("chart.uncategorized"),
    value: s.total,
    color: CHART_COLORS[i % CHART_COLORS.length],
  }));

  return (
    <div className="ledger-chart-view">
      {/* 수입·지출 비교 바 */}
      <div className="ledger-chart-section">
        <h3 className="ledger-chart-section-title">{t("chart.compare")}</h3>
        <div className="ledger-overview-bars">
          <div className="ledger-overview-row">
            <span className="ledger-overview-label">{t("entry.income")}</span>
            <div className="ledger-overview-track">
              <div className="ledger-overview-bar income" style={{ width: `${incomeWidth}%` }} />
            </div>
            <span className="ledger-overview-amount income">{formatCurrency(summary.totalIncome)}</span>
          </div>
          <div className="ledger-overview-row">
            <span className="ledger-overview-label">{t("entry.expense")}</span>
            <div className="ledger-overview-track">
              <div className="ledger-overview-bar expense" style={{ width: `${expenseWidth}%` }} />
            </div>
            <span className="ledger-overview-amount expense">{formatCurrency(summary.totalExpense)}</span>
          </div>
        </div>
      </div>

      {/* 지출 카테고리 도넛 */}
      {expenseSlices.length > 0 && (
        <div className="ledger-chart-section">
          <h3 className="ledger-chart-section-title">{t("chart.expenseCategories")}</h3>
          <div className="ledger-chart-row">
            <DonutChart slices={expenseSlices} total={summary.totalExpense} centerLabel={t("entry.expense")} />
            <CategoryLegend slices={expenseSlices} total={summary.totalExpense} />
          </div>
        </div>
      )}

      {/* 예산 현황 */}
      {(() => {
        const budgetedCats = expenseStats
          .map((stat) => {
            const cat = categories.find((c) => c.id === stat.categoryId);
            return cat?.budgetLimit ? { stat, cat } : null;
          })
          .filter(Boolean) as { stat: CategoryStat; cat: LedgerCategory }[];

        if (budgetedCats.length === 0) return null;
        return (
          <div className="ledger-chart-section">
            <h3 className="ledger-chart-section-title">{t("chart.budget")}</h3>
            <div className="ledger-budget-list">
              {budgetedCats.map(({ stat, cat }) => {
                const used = stat.total;
                const limit = cat.budgetLimit!;
                const pct = Math.min((used / limit) * 100, 100);
                const over = used > limit;
                return (
                  <div key={cat.id} className="ledger-budget-item">
                    <div className="ledger-budget-header">
                      <span className="ledger-budget-name">
                        {cat.color && (
                          <span className="ledger-budget-dot" style={{ background: cat.color }} />
                        )}
                        {cat.name}
                      </span>
                      <span className={`ledger-budget-amounts ${over ? "over" : ""}`}>
                        {formatCurrency(used)} / {formatCurrency(limit)}
                      </span>
                    </div>
                    <div className="ledger-budget-track">
                      <div
                        className={`ledger-budget-bar ${over ? "over" : ""}`}
                        style={{ width: `${pct}%`, background: cat.color ?? "var(--accent-solid)" }}
                      />
                    </div>
                    {over && (
                      <p className="ledger-budget-over-msg">
                        {t("chart.overBudget", { amount: formatCurrency(used - limit) })}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}

      {/* 수입 카테고리 도넛 */}
      {incomeSlices.length > 0 && (
        <div className="ledger-chart-section">
          <h3 className="ledger-chart-section-title">{t("chart.incomeCategories")}</h3>
          <div className="ledger-chart-row">
            <DonutChart slices={incomeSlices} total={summary.totalIncome} centerLabel={t("entry.income")} />
            <CategoryLegend slices={incomeSlices} total={summary.totalIncome} />
          </div>
        </div>
      )}
    </div>
  );
}

// ── 항목 상세 패널 ────────────────────────────────────────────

interface EntryDetailPanelProps {
  entry: LedgerEntry;
  deleting: boolean;
  onClose: () => void;
  onEdit: (entry: LedgerEntry) => void;
  onDelete: (entry: LedgerEntry) => Promise<void>;
  onEntryUpdated: (entry: LedgerEntry) => void;
}

/** 영수증 요청 실패 문구: 서버가 준 이유(예: 저장소 연결 실패 — 다시 시도)를 그대로 보인다 */
async function receiptErrorText(res: Response, fallback: string): Promise<string> {
  try {
    const json = (await res.json()) as { error?: unknown };
    if (typeof json.error === "string" && json.error) return json.error;
  } catch {
    // 본문 없음
  }
  return `${fallback} (HTTP ${res.status})`;
}

function EntryDetailPanel({ entry, deleting, onClose, onEdit, onDelete, onEntryUpdated }: EntryDetailPanelProps) {
  const createdAt = formatDateTime(entry.createdAt);
  const updatedAt = formatDateTime(entry.updatedAt);
  const isModified = entry.createdAt !== entry.updatedAt;

  const [uploadingReceipt, setUploadingReceipt] = useState(false);
  const [deletingReceipt, setDeletingReceipt] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  // 영수증 보기: 로그인 토큰을 붙여 받아서 화면 안에 보여 준다 (주소만 여는 링크는 토큰이 없어 401)
  const [receiptView, setReceiptView] = useState<{ url: string; type: string } | null>(null);
  const [loadingReceipt, setLoadingReceipt] = useState(false);

  useEffect(() => () => { if (receiptView) URL.revokeObjectURL(receiptView.url); }, [receiptView]);
  useEffect(() => { setReceiptView(null); }, [entry.id, entry.receiptPath]);

  const handleReceiptView = async () => {
    setLoadingReceipt(true);
    setReceiptError(null);
    try {
      const res = await apiFetchRaw(`/api/ledger/entries/${entry.id}/receipt`);
      if (!res.ok) throw new Error(await receiptErrorText(res, t("detail.receiptOpenFailed")));
      const blob = await res.blob();
      setReceiptView({ url: URL.createObjectURL(blob), type: blob.type });
    } catch (err) {
      setReceiptError((err as Error).message);
    } finally {
      setLoadingReceipt(false);
    }
  };

  const handleReceiptUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingReceipt(true);
    setReceiptError(null);
    try {
      const buf = await file.arrayBuffer();
      // 로그인 토큰은 apiFetch가 붙인다 (예전에는 로그인 표시값 fs_auth를 토큰처럼 보내 401이었음)
      const res = await apiFetchRaw(`/api/ledger/entries/${entry.id}/receipt`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Filename": encodeURIComponent(file.name),
        },
        body: buf,
      });
      if (!res.ok) throw new Error(await receiptErrorText(res, t("detail.uploadFailed")));
      const json = await res.json() as { success: boolean; data?: { entry: LedgerEntry } };
      if (json.success && json.data?.entry) onEntryUpdated(json.data.entry);
    } catch (err) {
      setReceiptError((err as Error).message);
    } finally {
      setUploadingReceipt(false);
      e.target.value = "";
    }
  };

  const handleReceiptDelete = async () => {
    setDeletingReceipt(true);
    setReceiptError(null);
    try {
      const res = await apiFetchRaw(`/api/ledger/entries/${entry.id}/receipt`, { method: "DELETE" });
      if (!res.ok) throw new Error(await receiptErrorText(res, t("detail.deleteFailed")));
      const json = await res.json() as { success: boolean; data?: { entry: LedgerEntry } };
      if (json.success && json.data?.entry) onEntryUpdated(json.data.entry);
    } catch (err) {
      setReceiptError((err as Error).message);
    } finally {
      setDeletingReceipt(false);
    }
  };

  return (
    <>
      {/* 배경 딤 */}
      <div className="ledger-panel-backdrop" onClick={onClose} aria-hidden="true" />

      {/* 패널 본체 */}
      <aside className="ledger-detail-panel" role="complementary" aria-label={t("detail.label")}>
        {/* 헤더 */}
        <div className="ledger-panel-header">
          <span className={`ledger-badge ${entry.type}`}>
            {entry.type === "income" ? t("entry.income") : t("entry.expense")}
          </span>
          <button
            type="button"
            className="ledger-panel-close"
            onClick={onClose}
            aria-label={t("detail.close")}
          >
            <Icon name="x" />
          </button>
        </div>

        {/* 금액 + 날짜 */}
        <div className="ledger-panel-hero">
          <p className={`ledger-panel-amount ${entry.type}`}>
            {formatAmount(entry.amount, entry.type, entry.currency)}
          </p>
          {entry.converted && (
            <p className="ledger-panel-date">
              {convertedLabel(entry.converted)}
              {entry.converted.kind === "settled"
                ? ` ${t("detail.cardRate", { currency: entry.currency, rate: formatNumber(Math.round(entry.converted.rate * 100) / 100) })}`
                : ` ${t(entry.converted.kind === "settled-rate" ? "detail.rateFromSettled" : "detail.rateOn", { date: entry.converted.rateDate, rate: formatNumber(Math.round(entry.converted.rate * 100) / 100) })}`}
            </p>
          )}
          {entry.settledAmount != null && entry.settledCurrency && entry.converted?.kind !== "settled" && (
            <p className="ledger-panel-date">{t("detail.settled", { amount: formatMoney(entry.settledAmount, entry.settledCurrency) })}</p>
          )}
          <p className="ledger-panel-date">{formatDate(entry.date)}</p>
        </div>

        {/* 상세 정보 */}
        <dl className="ledger-panel-dl">
          <div className="ledger-panel-dl-row">
            <dt>{t("detail.description")}</dt>
            <dd>{entry.description || "—"}</dd>
          </div>

          {(isSubscriptionLink(entry) || entry.importKey) && (
            <div className="ledger-panel-dl-row">
              <dt>{t("detail.link")}</dt>
              <dd>
                {isSubscriptionLink(entry) && <span className="ledger-link-badge">{t("detail.subscriptionPayment")}</span>}
                {entry.importKey && <span className="ledger-link-badge muted">{t("detail.fromCsv")}</span>}
              </dd>
            </div>
          )}

          {entry.categoryName && (
            <div className="ledger-panel-dl-row">
              <dt>{t("entry.category")}</dt>
              <dd>{entry.categoryName}</dd>
            </div>
          )}

          {entry.paymentMethodName && (
            <div className="ledger-panel-dl-row">
              <dt>{t("manage.methods")}</dt>
              <dd>{entry.paymentMethodName}</dd>
            </div>
          )}

          {entry.notes && (
            <div className="ledger-panel-dl-row">
              <dt>{t("entry.notes")}</dt>
              <dd className="ledger-panel-notes">{entry.notes}</dd>
            </div>
          )}

          {entry.tags.length > 0 && (
            <div className="ledger-panel-dl-row">
              <dt>{t("entry.tags")}</dt>
              <dd>
                <div className="ledger-panel-tags">
                  {entry.tags.map((tag) => (
                    <span key={tag} className="ledger-panel-tag">{tag}</span>
                  ))}
                </div>
              </dd>
            </div>
          )}

          <div className="ledger-panel-dl-row ledger-panel-dl-meta">
            <dt>{t("entry.receipt")}</dt>
            <dd>
              {receiptError && (
                <p className="ledger-receipt-error">{receiptError}</p>
              )}
              {entry.receiptPath ? (
                <div className="ledger-receipt-section">
                  <button
                    type="button"
                    className="ledger-receipt-link"
                    disabled={loadingReceipt}
                    onClick={() => { void handleReceiptView(); }}
                  >
                    {loadingReceipt ? t("detail.opening") : receiptView ? t("detail.reload") : t("detail.viewReceipt")}
                  </button>
                  <button
                    type="button"
                    className="ledger-receipt-delete-btn"
                    disabled={deletingReceipt}
                    onClick={() => { void handleReceiptDelete(); }}
                  >
                    {deletingReceipt ? t("detail.deleting") : t("actions.delete")}
                  </button>
                  {receiptView && (
                    receiptView.type.startsWith("image/")
                      ? <img className="ledger-receipt-preview" src={receiptView.url} alt={t("entry.receipt")} />
                      : <a className="ledger-receipt-link" href={receiptView.url} target="_blank" rel="noopener noreferrer">{t("detail.openNewTab")}</a>
                  )}
                </div>
              ) : (
                <label className="ledger-receipt-upload-label">
                  {uploadingReceipt ? t("detail.uploading") : t("detail.attach")}
                  <input
                    type="file"
                    className="ledger-receipt-input"
                    accept="image/*,.pdf"
                    disabled={uploadingReceipt}
                    onChange={(e) => { void handleReceiptUpload(e); }}
                  />
                </label>
              )}
            </dd>
          </div>

          <div className="ledger-panel-dl-row ledger-panel-dl-meta">
            <dt>{t("detail.created")}</dt>
            <dd>{createdAt}</dd>
          </div>

          {isModified && (
            <div className="ledger-panel-dl-row ledger-panel-dl-meta">
              <dt>{t("detail.updated")}</dt>
              <dd>{updatedAt}</dd>
            </div>
          )}
        </dl>

        {/* 액션 */}
        <div className="ledger-panel-footer">
          <Button
            variant="danger"
            size="sm"
            loading={deleting}
            disabled={deleting}
            onClick={() => { void onDelete(entry); }}
          >
            {t("actions.delete")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => { onClose(); onEdit(entry); }}
          >
            {t("actions.edit")}
          </Button>
        </div>
      </aside>
    </>
  );
}

// ── CSV 가져오기 타입 ─────────────────────────────────────────

interface ImportMapping {
  dateCol: string;
  amountCol: string;
  outAmountCol?: string;
  typeCol?: string;
  incomeValues?: string[];
  fixedType?: EntryType;
  descriptionCol?: string;
  categoryCol?: string;
  paymentMethodCol?: string;
  notesCol?: string;
  tagsCol?: string;
  amountSignDeterminesType?: boolean;
  currencyCol?: string;
  currency?: string;
}

type ImportAction = "new" | "skip" | "link";

interface ImportCandidate {
  id: string;
  kind: "entry" | "subscription";
  entryId: string | null;
  sourceKey: string | null;
  serviceName: string | null;
  occurrenceStatus: string | null;
  date: string;
  amount: number;
  currency: string;
  description: string;
  score: number;
  reasons: string[];
}

interface ImportPreviewRow {
  rowIndex: number;
  raw: Record<string, string>;
  importKey: string;
  status: "new" | "imported" | "candidate";
  candidates: ImportCandidate[];
  defaultAction: ImportAction;
  defaultTarget: string | null;
  mapped: {
    date?: string;
    amount?: number;
    currency?: string;
    type?: EntryType;
    description?: string;
    categoryName?: string;
  };
  duplicate: boolean;
  parseError?: string;
}

interface ImportPreviewResult {
  headers: string[];
  rows: ImportPreviewRow[];
  detectedMapping: ImportMapping;
  totalRows: number;
  duplicateCount: number;
  errorCount: number;
  importedCount: number;
  candidateCount: number;
  subscriptionMatchCount: number;
}

interface ImportCommitResult {
  inserted: number;
  skippedDuplicates: number;
  linked: number;
  subscriptionMatched: number;
  skipped: number;
  errors: number;
}

interface RowChoice {
  action: ImportAction;
  target: string | null;
}

const ACTION_LABELS: Record<ImportAction, string> = translatedLabels(t, "csv.action", ["new", "link", "skip"]);

function candidateLabel(c: ImportCandidate): string {
  const what = c.kind === "subscription"
    ? t(c.occurrenceStatus === "paid" ? "csv.candSubscriptionPaid" : "csv.candSubscriptionUpcoming", { name: c.serviceName ?? "" })
    : t("csv.candEntry", { description: c.description || "—" });
  return `${what} · ${c.date} · ${formatMoney(c.amount, c.currency)}`;
}

// 헤더에는 ISO-8859-1 글자만 넣을 수 있어 한글 열 이름이 든 매핑은 encodeURIComponent 로 보낸다
// (단계 14 전에는 JSON 그대로 넣어서 한글 열 이름 파일의 "가져오기"가 브라우저에서 실패했음)
function headerJson(value: unknown): string {
  return encodeURIComponent(JSON.stringify(value));
}

// ── CSV 가져오기 모달 ─────────────────────────────────────────

interface CsvImportModalProps {
  onClose: () => void;
  onImported: () => Promise<void>;
}

function CsvImportModal({ onClose, onImported }: CsvImportModalProps) {
  const [step, setStep] = useState<"upload" | "preview" | "done">("upload");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [fileBuffer, setFileBuffer] = useState<ArrayBuffer | null>(null);
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<ImportPreviewResult | null>(null);
  const [mapping, setMapping] = useState<ImportMapping | null>(null);
  const [currency, setCurrency] = useState<string>(() => effectiveCurrency());
  const [choices, setChoices] = useState<Record<number, RowChoice>>({});
  const [onlyReview, setOnlyReview] = useState(false);
  const [commitResult, setCommitResult] = useState<ImportCommitResult | null>(null);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    const buf = await file.arrayBuffer();
    setFileBuffer(buf);
    setMapping(null); // 다른 파일이면 열을 다시 감지
    setError(null);
  };

  const handlePreview = async () => {
    if (!fileBuffer) { setError(t("csv.needFile")); return; }
    setLoading(true);
    setError(null);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
      if (mapping) headers["X-Override-Mapping"] = headerJson({ ...mapping, currency });
      const res = await apiFetchRaw(`/api/ledger/import/preview?currency=${currency}`, {
        method: "POST",
        headers,
        body: fileBuffer,
      });
      const json = await res.json() as { success: boolean; data?: ImportPreviewResult; error?: string };
      if (!json.success) throw new Error(apiErrorText(json.error, t("csv.previewFailed")));
      setPreview(json.data!);
      setMapping(json.data!.detectedMapping);
      setChoices({});
      setStep("preview");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const choiceOf = (row: ImportPreviewRow): RowChoice =>
    choices[row.rowIndex] ?? { action: row.defaultAction, target: row.defaultTarget };

  // 한 거래(후보)에는 한 줄만 연결할 수 있다 — 서버도 막지만 화면에서 먼저 알려 준다
  const usedTargets = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of preview?.rows ?? []) {
      const c = choices[r.rowIndex] ?? { action: r.defaultAction, target: r.defaultTarget };
      if (c.action === "link" && c.target) m.set(c.target, (m.get(c.target) ?? 0) + 1);
    }
    return m;
  }, [preview, choices]);
  const conflict = [...usedTargets.values()].some((n) => n > 1);

  const setChoice = (row: ImportPreviewRow, value: string) => {
    const next: RowChoice = value === "new" || value === "skip"
      ? { action: value, target: null }
      : { action: "link", target: value };
    setChoices((prev) => ({ ...prev, [row.rowIndex]: next }));
  };

  const handleCommit = async () => {
    if (!fileBuffer || !mapping || !preview) return;
    if (conflict) { setError(t("csv.duplicateLink")); return; }
    setLoading(true);
    setError(null);
    try {
      // 기본값과 다르게 고른 줄만 보낸다 (헤더 크기)
      const decisions = preview.rows
        .filter((r) => {
          const c = choices[r.rowIndex];
          return c && (c.action !== r.defaultAction || c.target !== r.defaultTarget);
        })
        .map((r) => ({ rowIndex: r.rowIndex, action: choices[r.rowIndex]!.action, ...(choices[r.rowIndex]!.target ? { target: choices[r.rowIndex]!.target } : {}) }));
      const res = await apiFetchRaw("/api/ledger/import/commit", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Import-Mapping": headerJson({ mapping: { ...mapping, currency }, skipDuplicates: true, decisions }),
        },
        body: fileBuffer,
      });
      const json = await res.json() as { success: boolean; data?: ImportCommitResult; error?: string };
      if (!json.success) throw new Error(apiErrorText(json.error, t("import.error")));
      setCommitResult(json.data!);
      setStep("done");
      await onImported();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const setMappingField = (field: keyof ImportMapping, value: string) => {
    setMapping((prev) => prev ? { ...prev, [field]: value || undefined } : prev);
  };

  const rows = preview ? (onlyReview ? preview.rows.filter((r) => r.status === "candidate") : preview.rows) : [];
  const counts = useMemo(() => {
    let create = 0, link = 0, skip = 0;
    for (const r of preview?.rows ?? []) {
      if (r.parseError || r.status === "imported") continue;
      const c = choices[r.rowIndex] ?? { action: r.defaultAction, target: r.defaultTarget };
      if (c.action === "new") create++;
      else if (c.action === "link") link++;
      else skip++;
    }
    return { create, link, skip };
  }, [preview, choices]);

  return (
    <Modal open onClose={onClose} title={t("import.title")} size="lg">
      {error && <Alert variant="error" onClose={() => setError(null)}>{error}</Alert>}

      {step === "upload" && (
        <div className="csv-import-upload">
          <p className="csv-import-desc">
            {t("csv.uploadHelp")}
          </p>
          <label className="csv-import-file-label">
            <span>{fileName || t("csv.pickFile")}</span>
            <input
              type="file"
              accept=".csv,text/csv"
              className="csv-import-file-input"
              onChange={(e) => { void handleFileChange(e); }}
            />
          </label>
          <div className="csv-mapping-row">
            <label htmlFor="csv-currency">{t("csv.fileCurrency")}</label>
            <select id="csv-currency" className="csv-mapping-select" value={currency} onChange={(e) => setCurrency(e.target.value)}>
              {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div className="csv-import-actions">
            <Button variant="secondary" onClick={onClose}>{t("actions.cancel")}</Button>
            <Button variant="primary" loading={loading} disabled={!fileBuffer || loading}
              onClick={() => { void handlePreview(); }}>
              {t("csv.preview")}
            </Button>
          </div>
        </div>
      )}

      {step === "preview" && preview && mapping && (
        <div className="csv-import-preview">
          <div className="csv-import-stats">
            <span>{t("csv.totalRows", { count: preview.totalRows })}</span>
            {preview.importedCount > 0 && <span>{t("csv.alreadyImported", { count: preview.importedCount })}</span>}
            {preview.candidateCount > 0 && <span className="warn">{t("csv.toCheck", { count: preview.candidateCount })}</span>}
            {preview.subscriptionMatchCount > 0 && <span className="ok">{t("csv.subscriptionMatch", { count: preview.subscriptionMatchCount })}</span>}
            {preview.errorCount > 0 && <span className="err">{t("csv.parseErrors", { count: preview.errorCount })}</span>}
          </div>
          <p className="csv-import-desc">
            {t("csv.matchHelp")}
          </p>

          <details className="csv-mapping-details">
            <summary>{t("csv.mappingTitle")}</summary>
            <div className="csv-mapping-grid">
              {(["dateCol", "amountCol", "outAmountCol", "descriptionCol", "typeCol", "categoryCol", "paymentMethodCol"] as const).map((field) => {
                const labels: Record<string, string> = {
                  dateCol: t("csv.col.date"), amountCol: mapping.outAmountCol ? t("csv.col.in") : t("csv.col.amount"), outAmountCol: t("csv.col.out"),
                  descriptionCol: t("csv.col.description"), typeCol: t("csv.col.type"), categoryCol: t("csv.col.category"), paymentMethodCol: t("csv.col.method"),
                };
                return (
                  <div key={field} className="csv-mapping-row">
                    <label>{labels[field]}</label>
                    <select
                      className="csv-mapping-select"
                      value={(mapping[field] as string) ?? ""}
                      onChange={(e) => setMappingField(field, e.target.value)}
                    >
                      <option value="">{t("csv.none")}</option>
                      {preview.headers.map((h) => <option key={h} value={h}>{h}</option>)}
                    </select>
                  </div>
                );
              })}
              <div className="csv-mapping-row">
                <label>{t("csv.fixedType")}</label>
                <select
                  className="csv-mapping-select"
                  value={mapping.fixedType ?? ""}
                  onChange={(e) => setMapping((prev) => prev ? {
                    ...prev,
                    fixedType: (e.target.value as EntryType) || undefined,
                  } : prev)}
                >
                  <option value="">{t("csv.auto")}</option>
                  <option value="expense">{t("entry.expense")}</option>
                  <option value="income">{t("entry.income")}</option>
                </select>
              </div>
              <div className="csv-mapping-row">
                <label>{t("csv.fileCurrency")}</label>
                <select className="csv-mapping-select" value={currency} onChange={(e) => setCurrency(e.target.value)}>
                  {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
            </div>
            <Button variant="secondary" size="sm" loading={loading}
              onClick={() => { void handlePreview(); }}>
              {t("csv.reanalyze")}
            </Button>
          </details>

          {preview.candidateCount > 0 && (
            <label className="csv-skip-dup-label">
              <input type="checkbox" checked={onlyReview} onChange={(e) => setOnlyReview(e.target.checked)} />
              {t("csv.onlyToCheck")}
            </label>
          )}

          <div className="csv-preview-table-wrap">
            <table className="csv-preview-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>{t("entry.date")}</th>
                  <th>{t("entry.amount")}</th>
                  <th>{t("detail.description")}</th>
                  <th>{t("csv.statusAction")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 200).map((row) => {
                  const c = choiceOf(row);
                  const selectValue = c.action === "link" && c.target ? c.target : c.action;
                  const dup = c.action === "link" && c.target ? (usedTargets.get(c.target) ?? 0) > 1 : false;
                  return (
                    <tr key={row.rowIndex}
                      className={row.parseError ? "csv-row-error" : row.status === "imported" ? "csv-row-dup" : row.status === "candidate" ? "csv-row-candidate" : ""}>
                      <td>{row.rowIndex + 1}</td>
                      <td>{row.mapped.date ?? "—"}</td>
                      <td className={`csv-amount ${row.mapped.type ?? ""}`}>
                        {row.mapped.amount != null ? formatAmount(row.mapped.amount, row.mapped.type ?? "expense", row.mapped.currency ?? currency) : "—"}
                      </td>
                      <td>{row.mapped.description ?? "—"}</td>
                      <td className="csv-row-action">
                        {row.parseError ? (
                          <span className="err">{t("csv.rowError", { error: row.parseError })}</span>
                        ) : row.status === "imported" ? (
                          <span className="csv-status">{t("csv.imported")}</span>
                        ) : (
                          <>
                            {row.status === "candidate" && <span className="csv-status warn">{t("csv.similar", { count: row.candidates.length })}</span>}
                            <select
                              aria-label={t("csv.rowAction", { row: row.rowIndex + 1 })}
                              className={`csv-mapping-select${dup ? " invalid" : ""}`}
                              value={selectValue}
                              onChange={(e) => setChoice(row, e.target.value)}
                            >
                              <option value="new">{ACTION_LABELS.new}</option>
                              {row.candidates.map((cand) => (
                                <option key={cand.id} value={cand.id}>{t("csv.linkTo", { label: candidateLabel(cand) })}</option>
                              ))}
                              <option value="skip">{ACTION_LABELS.skip}</option>
                            </select>
                            {c.action === "link" && c.target && (
                              <span className="csv-reasons">
                                {row.candidates.find((x) => x.id === c.target)?.reasons.join(" · ")}
                              </span>
                            )}
                            {dup && <span className="err">{t("csv.dupLink")}</span>}
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {rows.length > 200 && (
              <p className="csv-preview-more">{t("csv.moreRows", { count: rows.length - 200 })}</p>
            )}
          </div>

          <p className="csv-import-desc">
            {t("csv.plan", { create: counts.create, link: counts.link, skip: counts.skip })}
            {preview.importedCount > 0 && ` · ${t("csv.alreadyImported", { count: preview.importedCount })}`}
          </p>

          <div className="csv-import-actions">
            <Button variant="secondary" onClick={() => setStep("upload")}>{t("csv.reselect")}</Button>
            <Button variant="primary" loading={loading} disabled={loading || conflict}
              onClick={() => { void handleCommit(); }}>
              {t("tabs.import")}
            </Button>
          </div>
        </div>
      )}

      {step === "done" && commitResult && (
        <div className="csv-import-done">
          <p className="csv-done-title">{t("csv.doneTitle")}</p>
          <dl className="csv-done-stats">
            <div><dt>{t("csv.inserted")}</dt><dd>{t("csv.count", { count: commitResult.inserted })}</dd></div>
            <div><dt>{t("csv.linked")}</dt><dd>{t("csv.count", { count: commitResult.linked })}</dd></div>
            {commitResult.subscriptionMatched > 0 && <div><dt>{t("csv.subscriptionMatched")}</dt><dd>{t("csv.count", { count: commitResult.subscriptionMatched })}</dd></div>}
            <div><dt>{t("csv.skippedAll")}</dt><dd>{t("csv.count", { count: commitResult.skippedDuplicates - commitResult.linked + commitResult.skipped })}</dd></div>
            {commitResult.errors > 0 && <div><dt>{t("csv.errors")}</dt><dd>{t("csv.count", { count: commitResult.errors })}</dd></div>}
          </dl>
          <div className="csv-import-actions">
            <Button variant="primary" onClick={onClose}>{t("actions.close")}</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

// ── 메인 뷰 ──────────────────────────────────────────────────

export function LedgerView({ subRoute: _subRoute = "" }: { subRoute?: string }) {
  // 언어를 바꾸면 모듈 화면 전체를 다시 그린다 (문구는 ./i18n의 t)
  useTranslation("ledger");
  // 표시 설정(통화·시간대·언어)이 바뀌면 다시 그린다
  // 표시 통화가 바뀌면 목록·합계를 그 통화로 다시 받는다
  const displayCurrency = effectiveCurrency(useDisplayPrefs());
  const [year, setYear] = useState(() => getCurrentYearMonth().year);
  const [month, setMonth] = useState(() => getCurrentYearMonth().month);
  const [filterType, setFilterType] = useState<"all" | EntryType>("all");
  const [viewMode, setViewMode] = useState<"list" | "chart">("list");

  const [entries, setEntries] = useState<EntryRow[]>([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<LedgerSummary | null>(null);
  // 넘기는 중에도 남게 요약과 따로 둔다
  const [latestDate, setLatestDate] = useState<string | null>(null);
  const [categories, setCategories] = useState<LedgerCategory[]>([]);
  const [paymentMethods, setPaymentMethods] = useState<LedgerPaymentMethod[]>([]);

  const [loadingEntries, setLoadingEntries] = useState(false);
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [viewError, setViewError] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<LedgerEntry | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [detailEntry, setDetailEntry] = useState<LedgerEntry | null>(null);

  const PAGE_SIZE = 20;

  // ── 메타데이터 로드 ─────────────────────────────────────────

  const loadMeta = useCallback(async () => {
    const [catData, pmData] = await Promise.all([
      apiFetch<{ categories: LedgerCategory[] }>("/api/ledger/categories"),
      apiFetch<{ methods: LedgerPaymentMethod[] }>("/api/ledger/payment-methods"),
    ]);
    setCategories(catData.categories);
    setPaymentMethods(pmData.methods);
  }, []);

  useEffect(() => {
    loadMeta().catch(() => { /* 실패 시 빈 목록 유지 */ });
  }, [loadMeta]);

  // ── 항목 목록 로드 ───────────────────────────────────────────

  // 달·필터를 빨리 바꾸면 앞 요청의 답이 늦게 올 수 있다 — 마지막 요청의 답만 쓴다
  const entriesRequest = useRef(0);
  const summaryRequest = useRef(0);

  /** quiet: 저장·삭제 뒤 다시 받을 때 — 표를 그대로 두어 보던 쪽이 유지된다 */
  const loadEntries = useCallback(async (quiet = false) => {
    const request = ++entriesRequest.current;
    if (!quiet) setLoadingEntries(true);
    setViewError(null);
    try {
      const params = new URLSearchParams({ year: String(year), month: String(month), limit: String(FETCH_SIZE) });
      if (filterType !== "all") params.set("type", filterType);
      params.set("currency", displayCurrency);
      const data = await fetchAll((page) =>
        apiFetch<{ items: LedgerEntry[]; total: number }>(`/api/ledger/entries?${params}&page=${page}`),
      );
      if (request !== entriesRequest.current) return;
      setEntries(data.items as EntryRow[]);
      setTotal(data.total);
      // 열려 있는 상세도 새 값으로 (이 달 목록에 없으면 그대로 둔다)
      setDetailEntry((open) => (open ? data.items.find((e) => e.id === open.id) ?? open : open));
    } catch (err) {
      if (request === entriesRequest.current) setViewError((err as Error).message);
    } finally {
      if (request === entriesRequest.current) setLoadingEntries(false);
    }
  }, [year, month, filterType, displayCurrency]);

  // ── 요약 로드 ────────────────────────────────────────────────

  const loadSummary = useCallback(async () => {
    const request = ++summaryRequest.current;
    setLoadingSummary(true);
    try {
      const data = await apiFetch<{ summary: LedgerSummary }>(
        `/api/ledger/summary?year=${year}&month=${month}&currency=${displayCurrency}`,
      );
      if (request !== summaryRequest.current) return;
      setSummary(data.summary);
      setLatestDate(data.summary.latestDate);
    } catch {
      if (request === summaryRequest.current) setSummary(null);
    } finally {
      if (request === summaryRequest.current) setLoadingSummary(false);
    }
  }, [year, month, displayCurrency]);

  useEffect(() => { void loadEntries(); void loadSummary(); }, [loadEntries, loadSummary]);

  // ── 삭제 ────────────────────────────────────────────────────

  const handleDelete = async (entry: LedgerEntry) => {
    if (!confirm(t("list.confirmDelete", { name: entry.description || t("list.thisEntry") }))) return;
    setDeletingId(entry.id);
    try {
      await apiFetch(`/api/ledger/entries/${entry.id}`, { method: "DELETE" });
      // 상세 패널이 열려 있던 항목이면 닫기
      if (detailEntry?.id === entry.id) setDetailEntry(null);
      await loadEntries(true);
      await loadSummary();
    } catch (err) {
      setViewError((err as Error).message);
    } finally {
      setDeletingId(null);
    }
  };

  // ── 월 네비게이션 ────────────────────────────────────────────

  const prevMonth = () => {
    if (month === 1) { setYear((y) => y - 1); setMonth(12); }
    else setMonth((m) => m - 1);
  };
  const nextMonth = () => {
    if (month === 12) { setYear((y) => y + 1); setMonth(1); }
    else setMonth((m) => m + 1);
  };

  // ── CSV 내보내기 ─────────────────────────────────────────────

  const [exporting, setExporting] = useState(false);

  const handleExport = async () => {
    setExporting(true);
    try {
      const params = new URLSearchParams({ year: String(year), month: String(month) });
      if (filterType !== "all") params.set("type", filterType);
      const res = await apiFetchRaw(`/api/ledger/entries/export?${params}`);
      if (!res.ok) throw new Error(t("export.failed"));
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `ledger-${year}${String(month).padStart(2, "0")}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setViewError((err as Error).message);
    } finally {
      setExporting(false);
    }
  };

  // ── 모달 열기 ────────────────────────────────────────────────

  const openCreate = () => { setEditingEntry(null); setModalOpen(true); };
  const openEdit = (entry: LedgerEntry) => { setEditingEntry(entry); setModalOpen(true); };
  const closeModal = () => { setModalOpen(false); setEditingEntry(null); };
  const handleSaved = async () => {
    closeModal();
    await loadEntries(true);
    await loadSummary();
  };

  // ── DataTable 컬럼 정의 ──────────────────────────────────────

  const columns: TableColumn<EntryRow>[] = [
    {
      key: "date",
      label: t("entry.date"),
      sortable: true,
      width: "110px",
      render: (_v, row) => <span className="ledger-cell-date">{formatDate(row.date as string)}</span>,
    },
    {
      key: "type",
      label: t("entry.type"),
      width: "70px",
      render: (_v, row) => (
        <span className={`ledger-badge ${row.type as string}`}>
          {row.type === "income" ? t("entry.income") : t("entry.expense")}
        </span>
      ),
    },
    {
      key: "categoryName",
      label: t("entry.category"),
      width: "120px",
      render: (_v, row) => (
        <span className="ledger-cell-muted">{(row.categoryName as string | null) ?? "—"}</span>
      ),
    },
    {
      key: "description",
      label: t("detail.description"),
      render: (_v, row) => (
        <span className="ledger-cell-desc">
          {(row.description as string) || "—"}
          {isSubscriptionLink(row as unknown as LedgerEntry) && <span className="ledger-link-badge" title={t("list.subscriptionLinked")}>{t("list.subscription")}</span>}
        </span>
      ),
    },
    {
      key: "paymentMethodName",
      label: t("manage.methods"),
      width: "110px",
      render: (_v, row) => (
        <span className="ledger-cell-muted">{(row.paymentMethodName as string | null) ?? "—"}</span>
      ),
    },
    {
      key: "amount",
      label: t("entry.amount"),
      sortable: true,
      width: "130px",
      align: "right",
      render: (_v, row) => {
        const e = row as unknown as LedgerEntry;
        return (
          <span className={`ledger-cell-amount ${e.type}`}>
            {formatAmount(e.amount, e.type, e.currency)}
            {e.converted && (
              <span
                className={`ledger-cell-converted${e.converted.kind === "settled" ? " settled" : ""}`}
                title={e.converted.kind === "settled" ? t("list.settledTitle") : t("list.rateTitle", { date: e.converted.rateDate, rate: e.converted.rate })}
              >
                {convertedLabel(e.converted)}
              </span>
            )}
          </span>
        );
      },
    },
    {
      key: "id",
      label: "",
      width: "120px",
      render: (_v, row) => (
        <div className="ledger-cell-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="ledger-action-btn"
            onClick={() => setDetailEntry(row as unknown as LedgerEntry)}
          >
            {t("list.view")}
          </button>
          <button
            type="button"
            className="ledger-action-btn edit"
            onClick={() => openEdit(row as unknown as LedgerEntry)}
          >
            {t("actions.edit")}
          </button>
          <button
            type="button"
            className="ledger-action-btn delete"
            disabled={deletingId === row.id}
            onClick={() => { void handleDelete(row as unknown as LedgerEntry); }}
          >
            {deletingId === row.id ? "…" : t("actions.delete")}
          </button>
        </div>
      ),
    },
  ];

  // ── 렌더 ─────────────────────────────────────────────────────

  return (
    <div className="ledger-view">
      {/* 헤더 */}
      <div className="ledger-header">
        <div className="ledger-title-row">
          <h1 className="ledger-title">{t("title")}</h1>
          <div className="ledger-header-actions">
            <Button variant="ghost" size="sm" onClick={() => setManageOpen(true)}>
              {t("manage.button")}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setImportOpen(true)}>
              {t("import.title")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => { void handleExport(); }}
              loading={exporting}
              disabled={exporting}
            >
              {t("export.title")}
            </Button>
            <Button variant="primary" size="sm" className="ledger-add-btn" onClick={openCreate}><Icon name="plus" /> {t("list.add")}</Button>
          </div>
        </div>

        {/* 월 네비게이션 */}
        <div className="ledger-month-nav">
          <button type="button" className="ledger-month-btn" onClick={prevMonth} aria-label={t("list.prevMonth")}><Icon name="chevron-left" /></button>
          <span className="ledger-month-label">{t("list.monthTitle", { year, month })}</span>
          <button type="button" className="ledger-month-btn" onClick={nextMonth}
            aria-label={t("list.nextMonth")} disabled={!canGoNext({ year, month }, getCurrentYearMonth(), latestDate)}><Icon name="chevron-right" /></button>
        </div>
      </div>

      {/* 요약 카드 */}
      <SummaryCards summary={summary} loading={loadingSummary} />

      {/* 필터 탭 + 뷰 모드 토글 */}
      <div className="ledger-toolbar-row">
        <div className="ledger-filter-tabs">
          {(["all", "income", "expense"] as const).map((ty) => (
            <button key={ty} type="button"
              className={`ledger-filter-tab ${filterType === ty ? "active" : ""}`}
              onClick={() => setFilterType(ty)}>
              {ty === "all" ? t("list.all") : ty === "income" ? t("entry.income") : t("entry.expense")}
            </button>
          ))}
        </div>

        <div className="ledger-view-toggle">
          <button
            type="button"
            className={`ledger-view-toggle-btn ${viewMode === "list" ? "active" : ""}`}
            onClick={() => setViewMode("list")}
          >
            {t("list.listView")}
          </button>
          <button
            type="button"
            className={`ledger-view-toggle-btn ${viewMode === "chart" ? "active" : ""}`}
            onClick={() => setViewMode("chart")}
          >
            {t("list.chartView")}
          </button>
        </div>
      </div>

      {/* 에러 */}
      {viewError && (
        <Alert variant="error" onClose={() => setViewError(null)}>{viewError}</Alert>
      )}

      {/* 목록 or 차트 */}
      {viewMode === "list" ? (
        loadingEntries ? (
          <div className="ledger-loading">
            <Spinner size="lg" blocking />
          </div>
        ) : entries.length === 0 ? (
          <EmptyState
            title={t("empty.title")}
            description={t("empty.desc")}
            action={{ label: t("empty.addFirst"), icon: "plus", onClick: openCreate }}
          />
        ) : (
          <DataTable<EntryRow>
            columns={columns}
            rows={entries}
            rowKey="id"
            searchable={false}
            pageSize={PAGE_SIZE}
          />
        )
      ) : (
        <ChartView summary={summary} loading={loadingSummary} categories={categories} />
      )}

      {/* 총 건수 표시 (목록 모드, 페이지네이션 외부) */}
      {viewMode === "list" && !loadingEntries && total > PAGE_SIZE && (
        <p className="ledger-total-hint">{t("list.pageHint", { total: formatNumber(total), size: PAGE_SIZE })}</p>
      )}

      {/* 항목 폼 모달 */}
      {modalOpen && (
        <EntryModal
          editing={editingEntry}
          categories={categories}
          paymentMethods={paymentMethods}
          onClose={closeModal}
          onSaved={handleSaved}
        />
      )}

      {/* 카테고리·결제수단 관리 모달 */}
      {manageOpen && (
        <ManageModal
          categories={categories}
          paymentMethods={paymentMethods}
          onClose={() => setManageOpen(false)}
          onChanged={async () => {
            // 이름을 바꾸거나 지우면 목록·통계에 보이는 이름도 달라진다
            await Promise.all([loadMeta(), loadEntries(true), loadSummary()]);
          }}
        />
      )}

      {/* CSV 가져오기 모달 */}
      {importOpen && (
        <CsvImportModal
          onClose={() => setImportOpen(false)}
          onImported={async () => {
            await loadEntries();
            await loadSummary();
          }}
        />
      )}

      {/* 항목 상세 패널 */}
      {detailEntry && (
        <EntryDetailPanel
          entry={detailEntry}
          deleting={deletingId === detailEntry.id}
          onClose={() => setDetailEntry(null)}
          onEdit={openEdit}
          onDelete={handleDelete}
          onEntryUpdated={(updated) => {
            // 영수증만 바뀐 답에는 환산값이 없다 — 있던 것을 그대로 쓴다
            const row = { ...updated, converted: detailEntry.converted };
            setDetailEntry(row);
            setEntries((prev) =>
              prev.map((e) => (e.id === updated.id ? (row as EntryRow) : e)),
            );
          }}
        />
      )}

    </div>
  );
}
