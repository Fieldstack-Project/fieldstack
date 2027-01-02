import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Button, Card, FormField, Icon, InfoTip, Input, Modal, PageHeader, Select } from "@fieldstack/controls";

import { SwitchRow } from "../components/SwitchRow";
import { apiFetch } from "../lib/apiFetch";
import { INTEGRATION_TONE, Pill, Row, when, type IntegrationStatus } from "./AdminStatusPanel";

// ─── 외부 API ───────────────────────────────────────────────────────────────
// 밖의 서비스(환율·작품 정보 등)마다 카드 하나 — 켜고 끄기·키·요청 한도 (GET /admin/integrations).
// within 이 있는 연동(MyAnimeList 한국어 제목)은 카드를 따로 만들지 않고 그 카드 안에 둔다. 스위치는 연동마다 하나이고 그 연동만 켜고 끈다.
// 키는 저장만 하고 다시 보여 주지 않는다 (끝자리 모양만). 상태 화면에는 요약만 나온다.

/** 카드마다 본 연동과 그 안에 놓을 연동. 본 연동이 없으면 (모듈이 꺼짐 등) 딸린 연동도 카드로 보인다 */
export function integrationCards(all: IntegrationStatus[]): { item: IntegrationStatus; inner: IntegrationStatus[] }[] {
  return all
    .filter((it) => !all.some((x) => x.id === it.within))
    .map((item) => ({ item, inner: all.filter((x) => x.within === item.id) }));
}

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
        <div className="admin-columns admin-int-grid">
          {integrationCards(data.integrations).map(({ item, inner }) => (
            <IntegrationCard key={item.id} item={item} inner={inner} onChanged={() => void load()} />
          ))}
        </div>
      )}
    </>
  );
}

interface IntegrationCardProps {
  item: IntegrationStatus;
  /** 이 카드 안에 놓을 연동 */
  inner: IntegrationStatus[];
  onChanged: () => void;
}

export function IntegrationCard({ item, inner, onChanged }: IntegrationCardProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyOpen, setKeyOpen] = useState(false);
  const [keyValue, setKeyValue] = useState("");

  const call = async (path: string, init: RequestInit, ok: string) => {
    if (busy) return false;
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
  const patch = (id: string, body: { paused?: boolean; limit?: number | null; period?: "day" | "month" }, ok: string) =>
    call(`/admin/integrations/${id}`, { method: "PATCH", body: JSON.stringify(body) }, ok);
  const turn = (id: string, on: boolean) => void patch(id, { paused: !on }, t(on ? "adminStatus.int.resumed" : "adminStatus.int.pausedMsg"));
  const check = (id: string) => void call(`/admin/integrations/${id}/check`, { method: "POST", body: "{}" }, t("adminStatus.int.checkOk"));

  const saveLimit = (id: string, limit: number | null, period: "day" | "month") => void patch(id, { limit, period }, t("adminStatus.int.limitSaved"));
  const limitInvalid = () => { setMessage(null); setError(t("adminStatus.int.limitInvalid")); };

  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    const done = await call(`/admin/integrations/${item.id}/key`, { method: "PUT", body: JSON.stringify({ key: keyValue }) }, t("adminStatus.int.keySaved"));
    setKeyValue("");
    if (done) setKeyOpen(false);
  };
  const closeKey = () => { setKeyOpen(false); setKeyValue(""); };

  const { usage, limit } = item;
  const limitLabel = limit.count === null ? t("adminStatus.int.noLimit") : t(limit.period === "day" ? "adminStatus.int.perDay" : "adminStatus.int.perMonth", { count: limit.count });

  return (
    <Card
      icon="plug"
      title={item.name}
      info={item.description}
      actions={<Pill tone={INTEGRATION_TONE[item.state]}>{t(`adminStatus.intState.${item.state}`)}</Pill>}
    >
      <div className="admin-card-rows">
        <SwitchRow
          id={`use-${item.id}`}
          label={t("adminStatus.int.use")}
          checked={!item.paused}
          onChange={(on) => turn(item.id, on)}
        />

        {item.keyMode !== "none" && (
          <div className="admin-int-block">
            <div className="switch-row-name">
              <p className="switch-row-title">{t("adminStatus.int.apiKey")}</p>
              <InfoTip about={t("adminStatus.int.apiKey")} text={t("adminStatus.int.newKeyHelp")} />
            </div>
            <div className="admin-int-key">
              {item.key.set ? (
                <span>
                  <code>{item.key.hint ?? "••••"}</code>{" "}
                  <span className={item.key.readable ? "admin-status-muted" : "admin-status-err-text"}>
                    {item.key.readable ? t("adminStatus.int.keySavedAt", { at: when(item.key.updatedAt) }) : t("adminStatus.int.keyUnreadable")}
                  </span>
                </span>
              ) : (
                <span className="admin-status-muted">{t("adminStatus.int.keyNone")}{item.keyMode === "required" ? ` ${t("adminStatus.int.keyRequired")}` : ""}</span>
              )}
              <Button size="sm" type="button" disabled={busy} onClick={() => { setKeyValue(""); setError(null); setKeyOpen(true); }}>
                {item.key.set ? t("adminStatus.int.changeKey") : t("adminStatus.int.addKey")}
              </Button>
              {item.key.set && (
                <Button size="sm" variant="ghost" type="button" disabled={busy}
                  onClick={() => void call(`/admin/integrations/${item.id}/key`, { method: "DELETE" }, t("adminStatus.int.keyRemoved"))}>
                  {t("adminStatus.int.removeKey")}
                </Button>
              )}
            </div>
          </div>
        )}

        {inner.map((it) => (
          <InnerIntegration key={it.id} item={it} busy={busy} onTurn={turn} onCheck={check} onLimit={saveLimit} onLimitInvalid={limitInvalid} />
        ))}

        <LimitForm item={item} busy={busy} onSave={saveLimit} onInvalid={limitInvalid} />

        <dl className="admin-int-block admin-status-rows">
          <Row label={t("adminStatus.int.usedBy")}>{item.usedBy}</Row>
          <Row label={t("adminStatus.int.periodRequests")}>
            {t("adminStatus.int.times", { count: usage.requests })} <span className="admin-status-muted">({t("adminStatus.int.since", { start: usage.periodStart, limit: limitLabel })}{limit.isDefault ? ` · ${t("adminStatus.int.default")}` : ""})</span>
          </Row>
          <Row label={t("adminStatus.int.today")}>{t("adminStatus.int.todayValue", { count: usage.today, failures: usage.failures, blocked: usage.blocked })}</Row>
          <Row label={t("adminStatus.int.lastSuccess")}>{when(item.lastSuccessAt)}</Row>
          {item.lastError && <Row label={t("adminStatus.int.lastError")}><span className="admin-status-err-text">{item.lastError}</span></Row>}
        </dl>

        <div className="admin-int-foot">
          {item.canCheck && (
            <Button size="sm" type="button" disabled={busy || item.paused} title={t("adminStatus.int.checkTitle")} onClick={() => check(item.id)}>
              {t("adminStatus.int.check")}
            </Button>
          )}
          {item.homepage && <a className="admin-status-link" href={item.homepage} target="_blank" rel="noreferrer">{t("adminStatus.int.homepage")} <Icon name="external-link" size="sm" /></a>}
        </div>
        {message && <p className="admin-status-ok-text" role="status">{message}</p>}
        {error && !keyOpen && <p className="admin-status-err-text" role="alert">{error}</p>}
      </div>

      <Modal open={keyOpen} onClose={closeKey} title={t("adminStatus.int.keyModalTitle", { name: item.name })} size="sm">
        <form onSubmit={(e) => void saveKey(e)} style={{ display: "grid", gap: 12 }}>
          <FormField label={t("adminStatus.int.newKey")} htmlFor={`key-${item.id}`} helpText={t("adminStatus.int.newKeyHelp")}>
            <Input id={`key-${item.id}`} type="password" autoComplete="off" value={keyValue} onChange={(e) => setKeyValue(e.target.value)} autoFocus />
          </FormField>
          {error && <p className="admin-status-err-text" role="alert">{error}</p>}
          <div className="admin-modal-actions">
            <Button size="sm" type="button" onClick={closeKey}>{t("adminStatus.cancel")}</Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy || keyValue.trim() === ""} loading={busy}>{t("adminStatus.save")}</Button>
          </div>
        </form>
      </Modal>
    </Card>
  );
}

interface LimitFormProps {
  item: IntegrationStatus;
  busy: boolean;
  onSave: (id: string, limit: number | null, period: "day" | "month") => void;
  onInvalid: () => void;
}

function LimitForm({ item, busy, onSave, onInvalid }: LimitFormProps) {
  const { t } = useTranslation();
  const savedText = item.limit.count === null ? "" : String(item.limit.count);
  const [text, setText] = useState(savedText);
  const [period, setPeriod] = useState<"day" | "month">(item.limit.period);

  useEffect(() => {
    setText(savedText);
    setPeriod(item.limit.period);
  }, [savedText, item.limit.period]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    const limit = trimmed === "" ? null : Number(trimmed);
    if (limit !== null && (!Number.isInteger(limit) || limit < 0)) onInvalid();
    else onSave(item.id, limit, period);
  };

  return (
    <form className="admin-int-block admin-int-limit" onSubmit={submit}>
      <FormField label={t("adminStatus.int.limitLabel")} htmlFor={`limit-${item.id}`}>
        <Input id={`limit-${item.id}`} inputMode="numeric" value={text} placeholder={t("adminStatus.int.noLimit")} onChange={(e) => setText(e.target.value)} />
      </FormField>
      <FormField label={t("adminStatus.int.periodLabel")} htmlFor={`period-${item.id}`}>
        <Select id={`period-${item.id}`} value={period}
          options={[{ value: "day", label: t("adminStatus.int.day") }, { value: "month", label: t("adminStatus.int.month") }]}
          onChange={(e) => setPeriod(e.target.value === "day" ? "day" : "month")} />
      </FormField>
      <Button size="sm" type="submit" disabled={busy || (text.trim() === savedText && period === item.limit.period)}>{t("adminStatus.int.saveLimit")}</Button>
    </form>
  );
}

interface InnerIntegrationProps {
  item: IntegrationStatus;
  busy: boolean;
  onTurn: (id: string, on: boolean) => void;
  onCheck: (id: string) => void;
  onLimit: LimitFormProps["onSave"];
  onLimitInvalid: () => void;
}

/** 다른 연동의 카드 안에 놓인 연동 — 스위치는 이 연동만 켜고 끈다. 한도 칸은 예전에 정해 둔 한도가 있을 때만 (바꾸거나 없앨 수 있게) */
function InnerIntegration({ item, busy, onTurn, onCheck, onLimit, onLimitInvalid }: InnerIntegrationProps) {
  const { t } = useTranslation();
  const trouble = item.state === "error" || item.state === "limited";
  return (
    <div className="admin-int-block">
      <SwitchRow id={`use-${item.id}`} label={item.name} info={item.description} checked={!item.paused} onChange={(on) => onTurn(item.id, on)} />
      {trouble && item.lastError && <p className="admin-status-err-text">{item.lastError}</p>}
      {item.limit.count !== null && <LimitForm item={item} busy={busy} onSave={onLimit} onInvalid={onLimitInvalid} />}
      {item.canCheck && (
        <div>
          <Button size="sm" type="button" disabled={busy || item.paused} title={t("adminStatus.int.checkTitle")} onClick={() => onCheck(item.id)}>
            {t("adminStatus.int.check")}
          </Button>
        </div>
      )}
    </div>
  );
}
