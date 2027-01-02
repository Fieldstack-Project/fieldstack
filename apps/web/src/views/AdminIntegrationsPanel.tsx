import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Button, FormField, Icon, Input, Modal, PageHeader, Select } from "@fieldstack/controls";

import { apiFetch } from "../lib/apiFetch";
import { INTEGRATION_TONE, Pill, Row, when, type IntegrationStatus } from "./AdminStatusPanel";

// ─── 외부 API ───────────────────────────────────────────────────────────────
// 밖의 서비스(환율·작품 정보 등)마다 키·요청 한도·멈춤을 정한다 (GET /admin/integrations).
// 키는 저장만 하고 다시 보여 주지 않는다 (끝자리 모양만). 상태 화면에는 요약만 나온다.

export function AdminIntegrationsPanel() {
  const { t } = useTranslation();
  const [data, setData] = useState<{ integrations: IntegrationStatus[]; keySource: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch("/admin/integrations");
      const json = (await res.json()) as { success: boolean; error?: string; data?: { integrations: IntegrationStatus[]; keySource: string } };
      if (!res.ok || !json.success || !json.data) {
        setError(json.error ?? t("adminStatus.loadFailedHttp", { status: res.status }));
        return;
      }
      setError(null);
      setData(json.data);
    } catch {
      setError(t("adminStatus.serverError"));
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  const keySource = data?.keySource === "env" ? "keyEnv" : data?.keySource === "file" ? "keyFile" : "keyNoneSaved";
  return (
    <>
      <PageHeader
        title={t("admin.sections.integrations")}
        description={data ? `${t("adminStatus.int.intro")} ${t("adminStatus.int.keyEncryption")} ${t(`adminStatus.int.${keySource}`)}.` : undefined}
      />
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}
      {!data && !error && <p className="admin-status-muted">{t("admin.loadingList")}</p>}
      {data?.integrations.length === 0 && <p className="admin-status-muted">{t("adminStatus.int.empty")}</p>}
      {data && data.integrations.length > 0 && (
        <ul className="admin-status-integrations">
          {data.integrations.map((it) => <IntegrationCard key={it.id} item={it} onChanged={() => void load()} />)}
        </ul>
      )}
    </>
  );
}

function IntegrationCard({ item, onChanged }: { item: IntegrationStatus; onChanged: () => void }) {
  const { t } = useTranslation();
  const [limitText, setLimitText] = useState(item.limit.count === null ? "" : String(item.limit.count));
  const [period, setPeriod] = useState<"day" | "month">(item.limit.period);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const [keyValue, setKeyValue] = useState("");

  useEffect(() => {
    setLimitText(item.limit.count === null ? "" : String(item.limit.count));
    setPeriod(item.limit.period);
  }, [item.limit.count, item.limit.period]);

  const call = async (path: string, init: RequestInit, ok: string) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await apiFetch(path, { ...init, headers: { "Content-Type": "application/json" } });
      const json = (await res.json()) as { success: boolean; error?: unknown; data?: { ok?: boolean; error?: string } };
      if (!res.ok || !json.success) {
        setError(typeof json.error === "string" ? json.error : t("adminStatus.int.saveFailed"));
        return false;
      }
      if (json.data && json.data.ok === false) setError(json.data.error ?? t("adminStatus.int.connectFailed"));
      else setMessage(ok);
      onChanged();
      return true;
    } catch {
      setError(t("adminStatus.serverError"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveLimit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = limitText.trim();
    const limit = trimmed === "" ? null : Number(trimmed);
    if (limit !== null && (!Number.isInteger(limit) || limit < 0)) {
      setError(t("adminStatus.int.limitInvalid"));
      return;
    }
    void call(`/admin/integrations/${item.id}`, { method: "PATCH", body: JSON.stringify({ limit, period }) }, t("adminStatus.int.limitSaved"));
  };

  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    const done = await call(`/admin/integrations/${item.id}/key`, { method: "PUT", body: JSON.stringify({ key: keyValue }) }, t("adminStatus.int.keySaved"));
    setKeyValue("");
    if (done) setKeyOpen(false);
  };

  const stateText = t(`adminStatus.intState.${item.state}`);
  const stateTone = INTEGRATION_TONE[item.state];
  const limitLabel = item.limit.count === null ? t("adminStatus.int.noLimit") : t(item.limit.period === "day" ? "adminStatus.int.perDay" : "adminStatus.int.perMonth", { count: item.limit.count });

  return (
    <li className="admin-status-card admin-status-integration">
      <div className="admin-status-card-head">
        <div>
          <p className="admin-status-card-title">{item.name}</p>
          <p className="admin-status-muted">{item.description}</p>
        </div>
        <Pill tone={stateTone}>{stateText}</Pill>
      </div>
      <dl className="admin-status-rows">
        <Row label={t("adminStatus.int.usedBy")}>{item.usedBy}</Row>
        <Row label={t("adminStatus.int.periodRequests")}>
          {t("adminStatus.int.times", { count: item.usage.requests })} <span className="admin-status-muted">({t("adminStatus.int.since", { start: item.usage.periodStart, limit: limitLabel })}{item.limit.isDefault ? ` · ${t("adminStatus.int.default")}` : ""})</span>
        </Row>
        <Row label={t("adminStatus.int.today")}>{t("adminStatus.int.todayValue", { count: item.usage.today, failures: item.usage.failures, blocked: item.usage.blocked })}</Row>
        <Row label={t("adminStatus.int.lastSuccess")}>{when(item.lastSuccessAt)}</Row>
        {item.lastError && <Row label={t("adminStatus.int.lastError")}><span className="admin-status-err-text">{item.lastError}</span></Row>}
        <Row label={t("adminStatus.int.apiKey")}>
          {item.keyMode === "none" ? (
            <span className="admin-status-muted">{t("adminStatus.int.keyNotNeeded")}</span>
          ) : item.key.set ? (
            <>
              <code>{item.key.hint ?? "••••"}</code>{" "}
              <span className="admin-status-muted">({t("adminStatus.int.keySavedAt", { at: when(item.key.updatedAt) })}{item.key.readable ? "" : ` · ${t("adminStatus.int.keyUnreadable")}`})</span>
            </>
          ) : (
            <span className={item.keyMode === "required" ? "admin-status-err-text" : "admin-status-muted"}>{t("adminStatus.int.keyNone")}{item.keyMode === "required" ? ` ${t("adminStatus.int.keyRequired")}` : ""}</span>
          )}
        </Row>
      </dl>

      <form className="admin-status-limit-form" onSubmit={saveLimit}>
        <FormField label={t("adminStatus.int.limitLabel")} htmlFor={`limit-${item.id}`}>
          <Input id={`limit-${item.id}`} inputMode="numeric" value={limitText} placeholder={t("adminStatus.int.noLimit")}
            onChange={(e) => setLimitText(e.target.value)} disabled={busy} />
        </FormField>
        <FormField label={t("adminStatus.int.periodLabel")} htmlFor={`period-${item.id}`}>
          <Select id={`period-${item.id}`} value={period} disabled={busy}
            options={[{ value: "day", label: t("adminStatus.int.day") }, { value: "month", label: t("adminStatus.int.month") }]}
            onChange={(e) => setPeriod(e.target.value === "day" ? "day" : "month")} />
        </FormField>
        <Button size="sm" type="submit" disabled={busy}>{t("adminStatus.int.saveLimit")}</Button>
      </form>

      <div className="admin-status-actions">
        <Button size="sm" type="button" disabled={busy}
          onClick={() => void call(`/admin/integrations/${item.id}`, { method: "PATCH", body: JSON.stringify({ paused: !item.paused }) }, item.paused ? t("adminStatus.int.resumed") : t("adminStatus.int.pausedMsg"))}>
          {item.paused ? t("adminStatus.int.resume") : t("adminStatus.int.pause")}
        </Button>
        {item.keyMode !== "none" && (
          <Button size="sm" type="button" disabled={busy} onClick={() => { setKeyValue(""); setError(null); setKeyOpen(true); }}>
            {item.key.set ? t("adminStatus.int.changeKey") : t("adminStatus.int.addKey")}
          </Button>
        )}
        {item.keyMode !== "none" && item.key.set && (
          <Button size="sm" variant="ghost" type="button" disabled={busy}
            onClick={() => void call(`/admin/integrations/${item.id}/key`, { method: "DELETE" }, t("adminStatus.int.keyRemoved"))}>
            {t("adminStatus.int.removeKey")}
          </Button>
        )}
        {item.canCheck && (
          <Button size="sm" variant="ghost" type="button" disabled={busy || item.paused}
            title={t("adminStatus.int.checkTitle")}
            onClick={() => void call(`/admin/integrations/${item.id}/check`, { method: "POST", body: "{}" }, t("adminStatus.int.checkOk"))}>
            {t("adminStatus.int.check")}
          </Button>
        )}
        {item.homepage && <a className="admin-status-link" href={item.homepage} target="_blank" rel="noreferrer">{t("adminStatus.int.homepage")} <Icon name="external-link" size="sm" /></a>}
      </div>
      {message && <p className="admin-status-ok-text" role="status">{message}</p>}
      {error && !keyOpen && <p className="admin-status-err-text" role="alert">{error}</p>}

      <Modal open={keyOpen} onClose={() => { setKeyOpen(false); setKeyValue(""); }} title={t("adminStatus.int.keyModalTitle", { name: item.name })} size="sm">
        <form onSubmit={(e) => void saveKey(e)} style={{ display: "grid", gap: 12 }}>
          <FormField label={t("adminStatus.int.newKey")} helpText={t("adminStatus.int.newKeyHelp")}>
            <Input type="password" autoComplete="off" value={keyValue} onChange={(e) => setKeyValue(e.target.value)} autoFocus />
          </FormField>
          {error && <p className="admin-status-err-text" role="alert">{error}</p>}
          <div className="admin-modal-actions">
            <Button size="sm" type="button" onClick={() => { setKeyOpen(false); setKeyValue(""); }}>{t("adminStatus.cancel")}</Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy || keyValue.trim() === ""} loading={busy}>{t("adminStatus.save")}</Button>
          </div>
        </form>
      </Modal>
    </li>
  );
}
