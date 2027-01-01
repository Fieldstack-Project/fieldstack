import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { Button, FormField, Icon, Input, Modal, Select, Switch } from "@fieldstack/controls";

import { apiFetch } from "../lib/apiFetch";
import { formatDateTime } from "../lib/displayPrefs";

// ─── 관리 상태 화면 ─────────────────────────────────────────────────────────────
// GET /admin/system/status 하나로 앱 상태와 실패 원인을 보여 준다:
// 문제 목록 → 앱·실행 환경·데이터 폴더·DB·백업 → 모듈 → 외부 API 연동 → 터널·공유 링크 → 서버 설정 출처.
// 서버는 비밀값(DB 비밀번호·JWT 키·API 키·터널 토큰·설치 코드)을 보내지 않는다. API 키는 저장만 하고 끝자리 모양만 보인다.
// 관리자 확인에도 DB가 필요하므로, 상태를 못 불러오면 공개 /health로 DB·서버 상태만이라도 보여 준다.

type Level = "error" | "warn" | "info";

interface Problem { level: Level; area: string; message: string; hint?: string }

interface IntegrationStatus {
  id: string;
  name: string;
  description: string;
  usedBy: string;
  homepage: string | null;
  keyMode: "none" | "optional" | "required";
  key: { set: boolean; hint: string | null; updatedAt: string | null; readable: boolean };
  paused: boolean;
  limit: { count: number | null; period: "day" | "month"; isDefault: boolean };
  usage: { periodStart: string; requests: number; failures: number; blocked: number; today: number };
  state: "ok" | "error" | "limited" | "paused" | "no_key" | "key_unreadable" | "unused";
  lastError: string | null;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  canCheck: boolean;
}

interface ModuleRow {
  name: string;
  folder: string;
  displayName: string;
  version: string;
  enabled: boolean;
  state: "loaded" | "failed" | "disabled" | "not_loaded";
  failure: { stage: string; message: string; at: string } | null;
  missingDependencies: string[];
  usersDisabled: number;
  migrations: { applied: number; total: number; pending: string[] };
  dataFolderExists: boolean;
}

interface Report {
  generatedAt: string;
  summary: { level: "ok" | "warn" | "error"; problems: Problem[] };
  app: { version: string; release: Record<string, string> | null; node: string; platform: string; nodeEnv: string; startedAt: string; uptimeSec: number; mode: string };
  runtime: {
    kind: { kind: "container" | "systemd" | "direct"; reason: string; platform: string | null };
    user: { name: string | null; uid: number | null; gid: number | null; isRoot: boolean | null };
    listen: { address: string; port: number; family: string } | null;
    host: { value: string; source: string };
    port: { value: number; source: string };
    trustProxy: { value: string; source: string };
  };
  dataDir: {
    path: string; source: string; writable: boolean; checkedAt: string;
    problems: { path: string; code: string; text: string }[];
    disk: { totalBytes: number; freeBytes: number; availableBytes: number } | null;
    usage: { totalBytes: number; files: number; partial: boolean; parts: { name: string; bytes: number }[] };
    legacyData: number;
  };
  db: {
    provider: "postgres" | "sqlite";
    health: { status: "ok" | "error" | "not_connected"; code?: string };
    latencyMs: number | null;
    location: { kind: "sqlite"; file: string; sizeBytes: number | null } | { kind: "postgres"; host: string; port: string; database: string };
    serverVersion: string | null;
    migrations: { scope: string; applied: number; total: number; pending: string[]; lastAppliedAt: string | null }[];
  };
  backups: {
    feature: string;
    folder: string;
    folderSource: string;
    sameDiskAsData: boolean | null;
    schedule: { enabled: boolean; cron: string; timezone: string; nextRun: string | null };
    retention: { keepLast: number; maxAgeDays: number | null };
    includeSecretKey: boolean;
    running: { kind: string; trigger: string; startedAt: string; step: string } | null;
    lastSuccess: { finishedAt: string; file: string | null; sizeBytes: number | null; files: number | null } | null;
    lastFailure: { finishedAt: string; code: string; message: string; hint: string } | null;
    recent: { name: string; modifiedAt: string; sizeBytes: number; verified: boolean; trigger: string | null }[];
    note: string;
  };
  modules: ModuleRow[];
  moduleNote: string;
  integrations: { keySource: string; items: IntegrationStatus[]; note: string };
  storage: { items: StorageBackendInfo[]; note: string; error: string | null };
  tunnel: { running: boolean; mode: string | null; hasToken: boolean; binaryInstalled: boolean | null };
  sharing: { enabled: boolean; domainConfigured: boolean };
  settings: { key: string; envName: string; fileKey: string | null; value: string; source: string }[];
}

/** 저장소 하나 (GET /admin/system/status의 storage.items, GET /admin/storage의 backends) */
export interface StorageBackendInfo {
  id: string;
  kind: "local" | "nas" | "s3";
  name: string;
  builtin: boolean;
  location: string;
  config: { path?: string; endpoint?: string; region?: string; bucket?: string; pathStyle?: boolean; prefix?: string };
  credentials: { set: boolean; hint: string | null; readable: boolean } | null;
  state: "ok" | "error" | "unknown";
  lastError: string | null;
  lastCheckedAt: string | null;
  lastOkAt: string | null;
  files: number;
  bytes: number;
  scopes: string[];
  isDefault: boolean;
}

export function storageKindText(t: TFunction, kind: StorageBackendInfo["kind"]): string {
  return t(`adminStatus.storageKind.${kind}`);
}
const STORAGE_STATE_TONE: Record<StorageBackendInfo["state"], "ok" | "err" | "muted"> = { ok: "ok", error: "err", unknown: "muted" };
export function storageState(t: TFunction, state: StorageBackendInfo["state"]): [string, "ok" | "err" | "muted"] {
  return [t(`adminStatus.storageState.${state}`), STORAGE_STATE_TONE[state]];
}

interface PublicHealth {
  status: string;
  mode: string;
  installed: boolean;
  ready: boolean;
  db: { status: string; code?: string };
  error?: { code: string; message: string };
}

// ── 표시 도우미 ────────────────────────────────────────────────

export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** 시각 표시 — 개인 설정의 시간대·언어 (lib/displayPrefs) */
export function when(iso: string | null | undefined): string {
  return formatDateTime(iso);
}

function duration(t: TFunction, sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d > 0 ? t("adminStatus.duration.dh", { d, h }) : h > 0 ? t("adminStatus.duration.hm", { h, m }) : t("adminStatus.duration.m", { m });
}

export function Pill({ tone, children }: { tone: "ok" | "warn" | "err" | "info" | "muted"; children: ReactNode }) {
  return <span className={`admin-status-pill admin-status-pill-${tone}`}>{children}</span>;
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="admin-status-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const SUMMARY_TONE = { ok: "ok", warn: "warn", error: "err" } as const;
const LEVEL_TONE: Record<Level, "err" | "warn" | "info"> = { error: "err", warn: "warn", info: "info" };
const MODULE_TONE: Record<ModuleRow["state"], "ok" | "err" | "muted" | "warn"> = { loaded: "ok", failed: "err", disabled: "muted", not_loaded: "warn" };
const INTEGRATION_TONE: Record<IntegrationStatus["state"], "ok" | "err" | "warn" | "muted"> = {
  ok: "ok", error: "err", limited: "warn", paused: "muted", no_key: "warn", key_unreadable: "err", unused: "muted",
};

// ── 외부 API 연동 카드 ─────────────────────────────────────────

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
          <Button size="sm" type="button" disabled={busy} onClick={() => { setKeyValue(""); setKeyOpen(true); }}>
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
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}

      <Modal open={keyOpen} onClose={() => { setKeyOpen(false); setKeyValue(""); }} title={t("adminStatus.int.keyModalTitle", { name: item.name })} size="sm">
        <form onSubmit={(e) => void saveKey(e)} style={{ display: "grid", gap: 12 }}>
          <FormField label={t("adminStatus.int.newKey")} helpText={t("adminStatus.int.newKeyHelp")}>
            <Input type="password" autoComplete="off" value={keyValue} onChange={(e) => setKeyValue(e.target.value)} autoFocus />
          </FormField>
          <div className="admin-modal-actions">
            <Button size="sm" type="button" onClick={() => { setKeyOpen(false); setKeyValue(""); }}>{t("adminStatus.cancel")}</Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy || keyValue.trim() === ""} loading={busy}>{t("adminStatus.save")}</Button>
          </div>
        </form>
      </Modal>
    </li>
  );
}

// ── 패널 ──────────────────────────────────────────────────────

export function AdminStatusPanel() {
  const { t } = useTranslation();
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<PublicHealth | null>(null);
  const [shareBusy, setShareBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch("/admin/system/status");
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: Report; error?: string };
      if (res.ok && json.success && json.data) {
        setReport(json.data);
        setError(null);
        setHealth(null);
        return;
      }
      setError(typeof json.error === "string" ? json.error : t("adminStatus.loadFailedHttp", { status: res.status }));
    } catch {
      setError(t("adminStatus.serverError"));
    } finally {
      setLoading(false);
    }
    // 관리자 확인에 DB가 필요하다 — DB가 끊겼으면 공개 상태라도 보여 준다
    try {
      const res = await fetch("/health");
      setHealth((await res.json()) as PublicHealth);
    } catch {
      setHealth(null);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const toggleShare = async (enabled: boolean) => {
    setShareBusy(true);
    try {
      await apiFetch("/core/share/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }) });
      await load();
    } finally {
      setShareBusy(false);
    }
  };

  const header = (
    <div className="admin-content-header">
      <div>
        <p className="admin-kicker">{t("adminStatus.kicker")}</p>
        <h1 className="admin-content-title" id="admin-title">{t("adminStatus.title")}</h1>
      </div>
      <div className="admin-status-actions">
        {report && <Pill tone={SUMMARY_TONE[report.summary.level]}>{t(`adminStatus.summary.${report.summary.level}`)}</Pill>}
        <Button size="sm" type="button" onClick={() => void load()} disabled={loading} loading={loading}>{t("adminStatus.recheck")}</Button>
      </div>
    </div>
  );

  if (!report) {
    return (
      <>
        {header}
        {loading && !error && <p className="admin-status-muted">{t("adminStatus.loading")}</p>}
        {error && (
          <div className="admin-status-problem admin-status-problem-error" role="alert">
            <strong>{t("adminStatus.loadFailed")}</strong>
            <p>{error}</p>
            {health && (
              <p>
                {t("adminStatus.publicHealth", { mode: health.mode, db: health.db.status })}{health.db.code ? ` (${health.db.code})` : ""}
                {health.error ? ` · ${health.error.message}` : ""}.{" "}
                {health.db.status === "error" && t("adminStatus.dbDown")}
              </p>
            )}
          </div>
        )}
      </>
    );
  }

  const r = report;
  const disk = r.dataDir.disk;
  const usedPct = disk && disk.totalBytes > 0 ? Math.round(((disk.totalBytes - disk.availableBytes) / disk.totalBytes) * 100) : null;
  const loc = r.db.location;

  return (
    <>
      {header}
      {error && <p className="admin-status-err-text" role="alert">{t("adminStatus.recheckFailed", { error, at: when(r.generatedAt) })}</p>}

      {/* 문제 목록 */}
      <section aria-label={t("adminStatus.problems")} className="admin-status-problems">
        {r.summary.problems.length === 0 && <div className="admin-status-problem admin-status-problem-ok">{t("adminStatus.noProblems")}</div>}
        {r.summary.problems.map((p, i) => (
          <div key={`${p.area}-${i}`} className={`admin-status-problem admin-status-problem-${p.level}`}>
            <Pill tone={LEVEL_TONE[p.level]}>{t(`adminStatus.level.${p.level}`)}</Pill>
            <div>
              <strong>{p.message}</strong>
              {p.hint && <p>{p.hint}</p>}
            </div>
          </div>
        ))}
      </section>

      <div className="admin-status-grid">
        <section className="admin-status-card" aria-label={t("adminStatus.app.title")}>
          <p className="admin-status-card-title">{t("adminStatus.app.title")}</p>
          <dl className="admin-status-rows">
            <Row label={t("adminStatus.app.version")}>{r.app.version}{r.app.release ? <span className="admin-status-muted"> · {t("adminStatus.app.release")} {r.app.release["id"] ?? ""}</span> : null}</Row>
            {r.app.release?.["commit"] && <Row label={t("adminStatus.app.commit")}>{r.app.release["commit"]}</Row>}
            <Row label={t("adminStatus.app.mode")}>{r.app.nodeEnv === "production" ? t("adminStatus.app.production") : t("adminStatus.app.development", { env: r.app.nodeEnv })}</Row>
            <Row label="Node.js">{r.app.node} · {r.app.platform}</Row>
            <Row label={t("adminStatus.app.started")}>{when(r.app.startedAt)} <span className="admin-status-muted">({t("adminStatus.app.uptime", { duration: duration(t, r.app.uptimeSec) })})</span></Row>
          </dl>
        </section>

        <section className="admin-status-card" aria-label={t("adminStatus.runtime.title")}>
          <p className="admin-status-card-title">{t("adminStatus.runtime.title")}</p>
          <dl className="admin-status-rows">
            <Row label={t("adminStatus.runtime.kind")}>{t(`adminStatus.runKind.${r.runtime.kind.kind}`)}{r.runtime.kind.platform ? ` (${r.runtime.kind.platform})` : ""} <span className="admin-status-muted">— {r.runtime.kind.reason}</span></Row>
            <Row label={t("adminStatus.runtime.user")}>
              {r.runtime.user.name ?? t("adminStatus.runtime.noName")}{r.runtime.user.uid !== null ? ` (uid ${r.runtime.user.uid})` : ""}{" "}
              {r.runtime.user.isRoot === true ? <Pill tone="warn">root</Pill> : r.runtime.user.isRoot === false ? <Pill tone="ok">{t("adminStatus.runtime.notRoot")}</Pill> : <span className="admin-status-muted">{t("adminStatus.runtime.windows")}</span>}
            </Row>
            <Row label={t("adminStatus.runtime.listen")}>{r.runtime.listen ? <code>{r.runtime.listen.address}:{r.runtime.listen.port}</code> : "—"}</Row>
            <Row label={t("adminStatus.runtime.hostSetting")}>{r.runtime.host.value} <span className="admin-status-muted">({r.runtime.host.source})</span> · {t("adminStatus.runtime.port")} {r.runtime.port.value} <span className="admin-status-muted">({r.runtime.port.source})</span></Row>
            <Row label={t("adminStatus.runtime.trustProxy")}>{r.runtime.trustProxy.value} <span className="admin-status-muted">({r.runtime.trustProxy.source})</span></Row>
          </dl>
        </section>

        <section className="admin-status-card" aria-label={t("adminStatus.data.title")}>
          <p className="admin-status-card-title">{t("adminStatus.data.title")}</p>
          <dl className="admin-status-rows">
            <Row label={t("adminStatus.data.location")}><code className="admin-status-path">{r.dataDir.path}</code> <span className="admin-status-muted">({r.dataDir.source})</span></Row>
            <Row label={t("adminStatus.data.write")}>
              {r.dataDir.writable ? <Pill tone="ok">{t("adminStatus.data.writable")}</Pill> : <Pill tone="err">{t("adminStatus.data.notWritable")}</Pill>}
              {r.dataDir.problems.map((p) => <div key={p.path} className="admin-status-err-text"><code className="admin-status-path">{p.path}</code>: {p.code} ({p.text})</div>)}
            </Row>
            <Row label={t("adminStatus.data.disk")}>
              {disk ? <>{t("adminStatus.data.diskValue", { free: bytes(disk.availableBytes), total: bytes(disk.totalBytes) })}{usedPct !== null ? ` ${t("adminStatus.data.used", { pct: usedPct })}` : ""}</> : t("adminStatus.unknown")}
              {usedPct !== null && <div className="admin-status-bar" aria-hidden="true"><span style={{ width: `${usedPct}%` }} className={usedPct > 95 ? "is-err" : usedPct > 85 ? "is-warn" : ""} /></div>}
            </Row>
            <Row label={t("adminStatus.data.usage")}>
              {bytes(r.dataDir.usage.totalBytes)} · {t("adminStatus.data.files", { count: r.dataDir.usage.files })}{r.dataDir.usage.partial ? ` ${t("adminStatus.data.partial")}` : ""}
              <div className="admin-status-muted">{r.dataDir.usage.parts.map((p) => `${t(`adminStatus.part.${p.name}`, { defaultValue: p.name })} ${bytes(p.bytes)}`).join(" · ")}</div>
            </Row>
          </dl>
        </section>

        <section className="admin-status-card" aria-label={t("adminStatus.db.title")}>
          <p className="admin-status-card-title">{t("adminStatus.db.title")}</p>
          <dl className="admin-status-rows">
            <Row label={t("adminStatus.db.kind")}>{r.db.provider === "postgres" ? "PostgreSQL" : "SQLite"}{r.db.serverVersion ? ` ${r.db.serverVersion}` : ""}</Row>
            <Row label={t("adminStatus.db.connection")}>
              {r.db.health.status === "ok" ? <Pill tone="ok">{t("adminStatus.ok")}{r.db.latencyMs !== null ? ` · ${r.db.latencyMs}ms` : ""}</Pill> : <Pill tone="err">{r.db.health.code ?? r.db.health.status}</Pill>}
            </Row>
            <Row label={t("adminStatus.data.location")}>
              {loc.kind === "sqlite"
                ? <><code className="admin-status-path">{loc.file}</code> <span className="admin-status-muted">({bytes(loc.sizeBytes)})</span></>
                : <code>{loc.host}:{loc.port}/{loc.database}</code>}
            </Row>
            <Row label={t("adminStatus.db.migrations")}>
              <ul className="admin-status-list">
                {r.db.migrations.map((m) => (
                  <li key={m.scope}>
                    {m.scope}: {m.applied}/{m.total}{" "}
                    {m.pending.length > 0 ? <span className="admin-status-err-text">{t("adminStatus.db.pending", { list: m.pending.join(", ") })}</span> : <span className="admin-status-muted">{m.lastAppliedAt ? t("adminStatus.db.lastApplied", { at: when(m.lastAppliedAt) }) : ""}</span>}
                  </li>
                ))}
              </ul>
            </Row>
          </dl>
        </section>

        <section className="admin-status-card" aria-label={t("adminStatus.backup.title")}>
          <p className="admin-status-card-title">{t("adminStatus.backup.title")}</p>
          <dl className="admin-status-rows">
            <Row label={t("adminStatus.int.lastSuccess")}>
              {r.backups.lastSuccess
                ? <>{when(r.backups.lastSuccess.finishedAt)} · {bytes(r.backups.lastSuccess.sizeBytes)} · {t("adminStatus.backup.attachments", { count: r.backups.lastSuccess.files ?? 0 })}</>
                : <Pill tone="warn">{t("adminStatus.backup.none")}</Pill>}
            </Row>
            {r.backups.lastFailure && (
              <Row label={t("adminStatus.backup.lastFailure")}>
                <span className="admin-status-err-text">{when(r.backups.lastFailure.finishedAt)} · {r.backups.lastFailure.message}</span>
              </Row>
            )}
            {r.backups.running && <Row label={t("adminStatus.backup.running")}><Pill tone="info">{r.backups.running.step}</Pill></Row>}
            <Row label={t("adminStatus.backup.schedule")}>
              {r.backups.schedule.enabled
                ? <><code>{r.backups.schedule.cron}</code> ({r.backups.schedule.timezone}) · {t("adminStatus.backup.next", { at: when(r.backups.schedule.nextRun) })}</>
                : <Pill tone="warn">{t("adminStatus.off")}</Pill>}
            </Row>
            <Row label={t("adminStatus.backup.retention")}>{t("adminStatus.backup.keepLast", { count: r.backups.retention.keepLast })}{r.backups.retention.maxAgeDays ? ` · ${t("adminStatus.backup.maxAge", { count: r.backups.retention.maxAgeDays })}` : ""}</Row>
            <Row label={t("adminStatus.backup.folder")}><code>{r.backups.folder}</code> <span className="admin-status-muted">({r.backups.folderSource}{r.backups.sameDiskAsData ? ` · ${t("adminStatus.backup.sameDisk")}` : ""})</span></Row>
          </dl>
          {r.backups.recent.length === 0
            ? <p className="admin-status-muted">{t("adminStatus.backup.noFiles")}</p>
            : (
              <ul className="admin-status-list">
                {r.backups.recent.map((b) => (
                  <li key={b.name}>
                    <code>{b.name}</code> · {when(b.modifiedAt)} · {bytes(b.sizeBytes)}
                    {!b.verified && <> <Pill tone="warn">{t("adminStatus.backup.noRecord")}</Pill></>}
                  </li>
                ))}
              </ul>
            )}
          <p className="admin-status-muted">{r.backups.note}</p>
        </section>

        <section className="admin-status-card" aria-label={t("adminStatus.ext.title")}>
          <p className="admin-status-card-title">{t("adminStatus.ext.title")}</p>
          <dl className="admin-status-rows">
            <Row label={t("adminStatus.ext.tunnel")}>
              {r.tunnel.running ? <Pill tone="warn">{t("adminStatus.ext.tunnelOn")}</Pill> : <Pill tone="muted">{t("adminStatus.off")}</Pill>}{" "}
              <span className="admin-status-muted">{t("adminStatus.ext.token")} {r.tunnel.hasToken ? t("adminStatus.ext.tokenSaved") : t("adminStatus.none")} · cloudflared {r.tunnel.binaryInstalled === null ? t("adminStatus.unknown") : r.tunnel.binaryInstalled ? t("adminStatus.present") : t("adminStatus.none")}</span>
            </Row>
            <Row label={t("adminStatus.ext.sharing")}>
              <Switch checked={r.sharing.enabled} disabled={shareBusy} onChange={(v) => void toggleShare(v)} label={r.sharing.enabled ? t("adminStatus.on") : t("adminStatus.off")} />
              {!r.sharing.domainConfigured && <div className="admin-status-muted">{t("adminStatus.ext.noPublicUrl")}</div>}
            </Row>
          </dl>
        </section>
      </div>

      <section aria-label={t("adminStatus.storage.title")} className="admin-status-card">
        <p className="admin-status-card-title">{t("adminStatus.storage.title")}</p>
        <p className="admin-status-muted">{r.storage.note}</p>
        {r.storage.error && <p className="admin-status-err-text">{r.storage.error}</p>}
        <div className="admin-table-wrap admin-status-table-wrap">
          <table className="admin-table admin-status-table">
            <thead>
              <tr><th>{t("adminStatus.storage.colName")}</th><th>{t("adminStatus.storage.colState")}</th><th>{t("adminStatus.data.location")}</th><th>{t("adminStatus.storage.colFiles")}</th><th>{t("adminStatus.storage.colReason")}</th></tr>
            </thead>
            <tbody>
              {r.storage.items.map((b) => {
                const [text, tone] = storageState(t, b.state);
                return (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.name}</strong> <span className="admin-status-muted">{storageKindText(t, b.kind)}</span>
                      {b.isDefault && <> <Pill tone="info">{t("adminStatus.storage.default")}</Pill></>}
                    </td>
                    <td><Pill tone={tone}>{text}</Pill></td>
                    <td><code className="admin-status-path">{b.location}</code></td>
                    <td>{t("adminStatus.storage.fileCount", { count: b.files })}{b.bytes > 0 ? ` · ${bytes(b.bytes)}` : ""}</td>
                    <td>
                      {b.state === "error" && b.lastError && <div className="admin-status-err-text">{b.lastError}</div>}
                      <span className="admin-status-muted">{b.kind === "s3" ? t("adminStatus.storage.lastOp") : t("adminStatus.storage.justTested")}: {when(b.lastCheckedAt)}{b.lastOkAt ? ` · ${t("adminStatus.storage.lastOk", { at: when(b.lastOkAt) })}` : ""}</span>
                    </td>
                  </tr>
                );
              })}
              {r.storage.items.length === 0 && <tr><td colSpan={5} className="admin-status-muted">{t("adminStatus.storage.empty")}</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-label={t("adminStatus.mod.title")} className="admin-status-card">
        <p className="admin-status-card-title">{t("adminStatus.mod.title")}</p>
        <p className="admin-status-muted">{r.moduleNote}</p>
        <div className="admin-table-wrap admin-status-table-wrap">
          <table className="admin-table admin-status-table">
            <thead>
              <tr><th>{t("adminStatus.mod.title")}</th><th>{t("adminStatus.mod.colState")}</th><th>{t("adminStatus.mod.colReason")}</th><th>{t("adminStatus.mod.colUsersOff")}</th><th>{t("adminStatus.db.migrations")}</th></tr>
            </thead>
            <tbody>
              {r.modules.map((m) => {
                const text = t(`adminStatus.moduleState.${m.state}`);
                const tone = MODULE_TONE[m.state];
                return (
                  <tr key={m.folder}>
                    <td><strong>{m.name}</strong> <span className="admin-status-muted">v{m.version}</span></td>
                    <td><Pill tone={tone}>{text}</Pill></td>
                    <td>
                      {m.failure && <span className="admin-status-err-text">[{t(`adminStatus.stage.${m.failure.stage}`, { defaultValue: m.failure.stage })}] {m.failure.message}</span>}
                      {m.missingDependencies.length > 0 && <div className="admin-status-err-text">{t("adminStatus.mod.missingDeps", { list: m.missingDependencies.join(", ") })}</div>}
                      {!m.failure && m.state === "disabled" && <span className="admin-status-muted">{t("adminStatus.mod.disabledNote")}</span>}
                      {!m.failure && m.state === "not_loaded" && <span className="admin-status-muted">{t("adminStatus.mod.notLoadedNote")}</span>}
                    </td>
                    <td>{m.usersDisabled > 0 ? t("adminStatus.mod.people", { count: m.usersDisabled }) : "—"}</td>
                    <td>{m.migrations.total === 0 ? "—" : `${m.migrations.applied}/${m.migrations.total}`}</td>
                  </tr>
                );
              })}
              {r.modules.length === 0 && <tr><td colSpan={5} className="admin-status-muted">{t("adminStatus.mod.empty")}</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-label={t("adminStatus.int.title")} className="admin-status-section">
        <div>
          <p className="admin-status-card-title">{t("adminStatus.int.title")}</p>
          <p className="admin-status-muted">{r.integrations.note} {t("adminStatus.int.keyEncryption")} {r.integrations.keySource === "env" ? t("adminStatus.int.keyEnv") : r.integrations.keySource === "file" ? t("adminStatus.int.keyFile") : t("adminStatus.int.keyNoneSaved")}.</p>
        </div>
        <ul className="admin-status-integrations">
          {r.integrations.items.map((it) => <IntegrationCard key={it.id} item={it} onChanged={() => void load()} />)}
        </ul>
      </section>

      <details className="admin-status-card">
        <summary className="admin-status-card-title">{t("adminStatus.settings.title")}</summary>
        <div className="admin-table-wrap admin-status-table-wrap">
          <table className="admin-table admin-status-table">
            <thead><tr><th>{t("adminStatus.settings.colItem")}</th><th>{t("adminStatus.settings.colValue")}</th><th>{t("adminStatus.settings.colSource")}</th><th>{t("adminStatus.settings.colWhere")}</th></tr></thead>
            <tbody>
              {r.settings.map((s) => (
                <tr key={s.key}>
                  <td>{s.key}</td>
                  <td><code className="admin-status-path">{s.value}</code></td>
                  <td>{s.source === "env" ? t("adminStatus.settings.env") : s.source === "file" ? t("adminStatus.settings.file") : t("adminStatus.settings.default")}</td>
                  <td className="admin-status-muted">{s.envName}{s.fileKey ? ` · ${t("adminStatus.settings.file")} ${s.fileKey}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      <p className="admin-status-muted">{t("adminStatus.generatedAt", { at: when(r.generatedAt) })}</p>
    </>
  );
}
