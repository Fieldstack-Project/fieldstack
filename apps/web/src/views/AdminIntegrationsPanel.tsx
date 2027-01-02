import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Button, Card, FormField, Icon, InfoTip, Input, Modal, PageHeader, Select } from "@fieldstack/controls";

import { SwitchRow } from "../components/SwitchRow";
import { apiFetch } from "../lib/apiFetch";
import { INTEGRATION_TONE, Pill, Row, when, type IntegrationStatus } from "./AdminStatusPanel";

// ─── 외부 API ───────────────────────────────────────────────────────────────
// 밖의 서비스(환율·작품 정보 등)마다 카드 하나 — 켜고 끄기·키·요청 한도 (GET /admin/integrations).
// 다른 연동에 딸린 것(within — MyAnimeList 의 Wikidata)은 카드를 따로 만들지 않고 그 카드 안의 스위치 하나로 켜고 끈다.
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

  // 딸린 연동이라도 본래 연동이 없으면 (모듈이 꺼짐 등) 카드로 보인다
  const hasParent = (it: IntegrationStatus) => it.within !== null && data?.integrations.some((x) => x.id === it.within) === true;
  // 키를 저장한 적이 없으면 암호화 키도 아직 없다
  const keySource = data?.keySource === "env" ? "keyEnv" : data?.keySource === "file" ? "keyFile" : null;
  return (
    <>
      <PageHeader
        title={t("admin.sections.integrations")}
        description={keySource ? `${t("adminStatus.int.intro")} ${t("adminStatus.int.keyEncryption")} ${t(`adminStatus.int.${keySource}`)}.` : t("adminStatus.int.intro")}
      />
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}
      {!data && !error && <p className="admin-status-muted">{t("admin.loadingList")}</p>}
      {data?.integrations.length === 0 && <p className="admin-status-muted">{t("adminStatus.int.empty")}</p>}
      {data && data.integrations.length > 0 && (
        <div className="admin-columns admin-int-grid">
          {data.integrations.filter((it) => !hasParent(it)).map((it) => (
            <IntegrationCard
              key={it.id}
              item={it}
              inner={data.integrations.filter((x) => x.within === it.id)}
              onChanged={() => void load()}
            />
          ))}
        </div>
      )}
    </>
  );
}

interface IntegrationCardProps {
  item: IntegrationStatus;
  /** 이 카드 안에서 켜고 끄는 연동 */
  inner: IntegrationStatus[];
  onChanged: () => void;
}

function IntegrationCard({ item, inner, onChanged }: IntegrationCardProps) {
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

  const saveLimit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = limitText.trim();
    const limit = trimmed === "" ? null : Number(trimmed);
    if (limit !== null && (!Number.isInteger(limit) || limit < 0)) {
      setMessage(null);
      setError(t("adminStatus.int.limitInvalid"));
      return;
    }
    void patch(item.id, { limit, period }, t("adminStatus.int.limitSaved"));
  };

  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    const done = await call(`/admin/integrations/${item.id}/key`, { method: "PUT", body: JSON.stringify({ key: keyValue }) }, t("adminStatus.int.keySaved"));
    setKeyValue("");
    if (done) setKeyOpen(false);
  };
  const closeKey = () => { setKeyOpen(false); setKeyValue(""); };

  const limitChanged = limitText.trim() !== (item.limit.count === null ? "" : String(item.limit.count)) || period !== item.limit.period;
  const { usage } = item;

  return (
    <Card
      icon="plug"
      title={item.name}
      info={[item.help, t("adminStatus.int.usedByText", { where: item.usedBy })].filter(Boolean).join(" ")}
      description={item.description}
      actions={<Pill tone={INTEGRATION_TONE[item.state]}>{t(`adminStatus.intState.${item.state}`)}</Pill>}
    >
      <div className="admin-card-rows">
        <SwitchRow
          id={`use-${item.id}`}
          label={t("adminStatus.int.use")}
          hint={t("adminStatus.int.useHint")}
          checked={!item.paused}
          onChange={(on) => turn(item.id, on)}
        />

        {item.keyMode !== "none" && (
          <div className="admin-int-block">
            <div className="switch-row-name">
              <p className="switch-row-title">{t("adminStatus.int.apiKey")}</p>
              <InfoTip about={t("adminStatus.int.apiKey")} text={t("adminStatus.int.keyInfo")} />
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

        {inner.length > 0 && <WikidataRow items={inner} busy={busy} onTurn={turn} onCheck={check} onClearLimit={(id) => void patch(id, { limit: null }, t("adminStatus.int.limitSaved"))} />}

        <form className="admin-int-block" onSubmit={saveLimit}>
          <div className="switch-row-name">
            <label htmlFor={`limit-${item.id}`}>{t("adminStatus.int.limit")}</label>
            <InfoTip about={t("adminStatus.int.limit")} text={t("adminStatus.int.limitInfo")} />
          </div>
          <div className="admin-int-limit">
            <Input id={`limit-${item.id}`} inputMode="numeric" value={limitText} placeholder={t("adminStatus.int.noLimit")}
              onChange={(e) => setLimitText(e.target.value)} />
            <Select aria-label={t("adminStatus.int.period")} value={period}
              options={[{ value: "day", label: t("adminStatus.int.day") }, { value: "month", label: t("adminStatus.int.month") }]}
              onChange={(e) => setPeriod(e.target.value === "day" ? "day" : "month")} />
            <Button size="sm" type="submit" disabled={busy || !limitChanged}>{t("adminStatus.int.saveLimit")}</Button>
          </div>
        </form>

        <dl className="admin-int-block admin-status-rows">
          <Row label={t("adminStatus.int.requests")}>
            {item.limit.period === "day" ? t("adminStatus.int.requestsDay", { today: usage.today }) : t("adminStatus.int.requestsMonth", { today: usage.today, count: usage.requests })}
            {usage.failures + usage.blocked > 0 && <span className="admin-status-muted"> ({t("adminStatus.int.problems", { failures: usage.failures, blocked: usage.blocked })})</span>}
          </Row>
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

interface WikidataRowProps {
  items: IntegrationStatus[];
  busy: boolean;
  onTurn: (id: string, on: boolean) => void;
  onCheck: (id: string) => void;
  onClearLimit: (id: string) => void;
}

/**
 * MyAnimeList 카드 안의 Wikidata 스위치. 서버에는 연동이 둘(작품 정보·한국어 제목)이지만 하나로 켜고 끈다.
 * 예전에 하나만 꺼 둔 값이 남아 있으면 켜진 것으로 보이고, 누르면 그때 둘이 같아진다.
 */
function WikidataRow({ items, busy, onTurn, onCheck, onClearLimit }: WikidataRowProps) {
  const { t } = useTranslation();
  const active = items.filter((it) => !it.paused);
  const on = active.length > 0;
  const checkable = active.find((it) => it.canCheck);
  const failed = active.find((it) => it.state === "error" && it.lastError);
  // 예전 화면에서 정해 둔 한도 — 여기서는 새로 정하지 않고 없애기만 한다
  const limited = items.filter((it) => it.limit.count !== null);
  return (
    <div className="admin-int-block">
      <SwitchRow
        id="use-wikidata"
        label={t("adminStatus.int.wikidata.label")}
        hint={t("adminStatus.int.wikidata.hint")}
        info={t("adminStatus.int.wikidata.info")}
        checked={on}
        onChange={(next) => items[0] && onTurn(items[0].id, next)}
      />
      {failed && <p className="admin-status-err-text">{failed.lastError}</p>}
      {limited.map((it) => (
        <div key={it.id} className="admin-security-row">
          <p className="admin-status-muted">
            {t("adminStatus.int.wikidata.limited", { limit: t(it.limit.period === "day" ? "adminStatus.int.perDay" : "adminStatus.int.perMonth", { count: it.limit.count ?? 0 }) })}
          </p>
          <Button size="sm" type="button" disabled={busy} onClick={() => onClearLimit(it.id)}>{t("adminStatus.int.wikidata.clearLimit")}</Button>
        </div>
      ))}
      {checkable && (
        <div>
          <Button size="sm" type="button" disabled={busy} title={t("adminStatus.int.checkTitle")} onClick={() => onCheck(checkable.id)}>
            {t("adminStatus.int.wikidata.check")}
          </Button>
        </div>
      )}
    </div>
  );
}
