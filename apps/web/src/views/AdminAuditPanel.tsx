import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, FormField, Icon, Input, Select } from "@fieldstack/controls";

import i18n from "../i18n";
import { apiFetch } from "../lib/apiFetch";
import { Pill, when } from "./AdminStatusPanel";

// ─── 감사 로그 (5부 F4) ───────────────────────────────────────────────────────
// 서버 GET /admin/audit (관리자만): 최신순·페이지, 분류·동작·결과·사용자·기간으로 거르기.
// 비밀번호·토큰·PIN·키 값은 서버가 처음부터 남기지 않는다.

interface AuditEntry {
  id: string;
  createdAt: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  target: string | null;
  result: "success" | "failure";
  ip: string | null;
  userAgent: string | null;
  detail: string | null;
}

interface AuditPage {
  items: AuditEntry[];
  total: number;
  page: number;
  pageSize: number;
}

interface ActionDef {
  action: string;
  label: string;
  category: string;
}

interface Catalog {
  actions: ActionDef[];
  categories: { category: string; label: string }[];
  retentionDays: number;
}

interface Filters {
  category: string;
  action: string;
  result: "" | "success" | "failure";
  actor: string;
  from: string;
  to: string;
}

const EMPTY: Filters = { category: "", action: "", result: "", actor: "", from: "", to: "" };
const PAGE_SIZE = 30;

/** 'YYYY-MM-DD' (이 기기 시간) → 그날 0시의 ISO 시각. addDays로 다음 날 0시(끝 날짜 포함용) */
function dayStartIso(day: string, addDays = 0): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + addDays, 0, 0, 0, 0);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function queryOf(f: Filters, page: number): string {
  const q = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
  if (f.action) q.set("action", f.action);
  else if (f.category) q.set("category", f.category);
  if (f.result) q.set("result", f.result);
  if (f.actor.trim()) q.set("actor", f.actor.trim());
  const from = f.from ? dayStartIso(f.from) : null;
  const to = f.to ? dayStartIso(f.to, 1) : null;
  if (from) q.set("from", from);
  if (to) q.set("to", to);
  return q.toString();
}

async function getJson<T>(path: string): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(path);
    const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: unknown };
    if (!res.ok || !json.success) {
      return { ok: false, error: typeof json.error === "string" ? json.error : i18n.t("adminStorage.requestFailed", { status: res.status }) };
    }
    return { ok: true, data: json.data as T };
  } catch {
    return { ok: false, error: i18n.t("adminStatus.serverError") };
  }
}

export function AdminAuditPanel() {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<AuditPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    void getJson<Catalog>("/admin/audit/actions").then((r) => {
      if (r.ok) setCatalog(r.data);
    });
  }, []);

  const load = useCallback(async (f: Filters, p: number) => {
    setLoading(true);
    const r = await getJson<AuditPage>(`/admin/audit?${queryOf(f, p)}`);
    setLoading(false);
    if (r.ok) {
      setData(r.data);
      setError(null);
    } else {
      setError(r.error);
    }
  }, []);

  useEffect(() => {
    void load(applied, page);
  }, [load, applied, page]);

  const labelOf = useMemo(() => {
    const map = new Map((catalog?.actions ?? []).map((a) => [a.action, a.label]));
    return (action: string) => map.get(action) ?? action;
  }, [catalog]);

  const actionOptions = useMemo(() => {
    const list = (catalog?.actions ?? []).filter((a) => !draft.category || a.category === draft.category);
    return [{ label: t("adminAudit.allActions"), value: "" }, ...list.map((a) => ({ label: a.label, value: a.action }))];
  }, [catalog, draft.category, t]);

  const onApply = (e: FormEvent) => {
    e.preventDefault();
    setPage(1);
    setApplied({ ...draft });
  };

  const onReset = () => {
    setDraft(EMPTY);
    setPage(1);
    setApplied(EMPTY);
  };

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const filtered = JSON.stringify(applied) !== JSON.stringify(EMPTY);

  return (
    <>
      <div className="admin-content-header">
        <h1 className="admin-content-title">{t("adminAudit.title")}</h1>
        <p className="admin-audit-note">
          {t("adminAudit.intro")} {catalog ? t("adminAudit.retention", { count: catalog.retentionDays }) : ""} {t("adminAudit.noSecrets")}
        </p>
      </div>

      <form className="admin-audit-filter-form" onSubmit={onApply} aria-label={t("adminAudit.filterLabel")}>
        <FormField label={t("adminAudit.category")} htmlFor="audit-category">
          <Select
            id="audit-category"
            value={draft.category}
            onChange={(e) => setDraft({ ...draft, category: e.target.value, action: "" })}
            options={[{ label: t("adminAudit.allCategories"), value: "" }, ...(catalog?.categories ?? []).map((c) => ({ label: c.label, value: c.category }))]}
          />
        </FormField>
        <FormField label={t("adminAudit.action")} htmlFor="audit-action">
          <Select id="audit-action" value={draft.action} onChange={(e) => setDraft({ ...draft, action: e.target.value })} options={actionOptions} />
        </FormField>
        <FormField label={t("adminAudit.result")} htmlFor="audit-result">
          <Select
            id="audit-result"
            value={draft.result}
            onChange={(e) => setDraft({ ...draft, result: e.target.value === "success" || e.target.value === "failure" ? e.target.value : "" })}
            options={[
              { label: t("adminAudit.all"), value: "" },
              { label: t("adminAudit.success"), value: "success" },
              { label: t("adminAudit.failure"), value: "failure" },
            ]}
          />
        </FormField>
        <FormField label={t("adminAudit.actor")} htmlFor="audit-actor">
          <Input id="audit-actor" value={draft.actor} onChange={(e) => setDraft({ ...draft, actor: e.target.value })} placeholder={t("adminAudit.actorPlaceholder")} autoComplete="off" />
        </FormField>
        <FormField label={t("adminAudit.from")} htmlFor="audit-from">
          <Input id="audit-from" type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />
        </FormField>
        <FormField label={t("adminAudit.to")} htmlFor="audit-to">
          <Input id="audit-to" type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />
        </FormField>
        <div className="admin-audit-filter-actions">
          <Button type="submit" variant="primary" size="sm" loading={loading}>{t("adminAudit.apply")}</Button>
          <Button type="button" variant="ghost" size="sm" onClick={onReset} disabled={!filtered && JSON.stringify(draft) === JSON.stringify(EMPTY)}>
            {t("adminAudit.reset")}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => void load(applied, page)}>{t("adminAudit.refresh")}</Button>
        </div>
      </form>

      {error && <Alert variant="error">{error}</Alert>}

      {data && data.items.length > 0 ? (
        <ul className="admin-audit-list" aria-label={t("adminAudit.listLabel")}>
          {data.items.map((item) => (
            <li key={item.id} className="admin-audit-item">
              <span className={`admin-audit-dot admin-audit-dot-${item.result === "success" ? "ok" : "err"}`} aria-hidden="true" />
              <span className="admin-audit-body">
                <span className="admin-audit-head">
                  <strong>{labelOf(item.action)}</strong>
                  <Pill tone={item.result === "success" ? "ok" : "err"}>{item.result === "success" ? t("adminAudit.success") : t("adminAudit.failure")}</Pill>
                </span>
                <span className="admin-audit-who">
                  {item.actorEmail ?? (item.actorId ? t("adminAudit.userId", { id: item.actorId }) : t("adminAudit.unknownActor"))}
                  {item.target ? <> <Icon name="arrow-right" size="sm" /> <span className="admin-audit-target">{item.target}</span></> : null}
                </span>
                {item.detail && <span className="admin-audit-detail">{item.detail}</span>}
                <span className="admin-audit-time" title={item.userAgent ?? undefined}>
                  {when(item.createdAt)}
                  {item.ip ? ` · ${item.ip}` : ""}
                  {item.userAgent ? ` · ${item.userAgent.length > 60 ? `${item.userAgent.slice(0, 59)}…` : item.userAgent}` : ""}
                </span>
              </span>
              <span className="admin-audit-type-badge">{item.action}</span>
            </li>
          ))}
        </ul>
      ) : (
        !error && <p className="admin-panel-empty">{loading ? t("adminStorage.loading") : filtered ? t("adminAudit.noMatch") : t("adminAudit.empty")}</p>
      )}

      {data && data.total > 0 && (
        <nav className="admin-audit-pager" aria-label={t("adminAudit.pagerLabel")}>
          <Button type="button" size="sm" variant="ghost" disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}><Icon name="chevron-left" /> {t("adminAudit.prev")}</Button>
          <span>
            {t("adminAudit.pageInfo", { count: data.total, total: data.total.toLocaleString(), page, pages })}
          </span>
          <Button type="button" size="sm" variant="ghost" disabled={page >= pages || loading} onClick={() => setPage(page + 1)}>{t("adminAudit.next")} <Icon name="chevron-right" /></Button>
        </nav>
      )}
    </>
  );
}
