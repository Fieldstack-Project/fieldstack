import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";

import { Button, FormField, Input, Modal, Select, Switch } from "@fieldstack/controls";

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

export const STORAGE_KIND_TEXT: Record<StorageBackendInfo["kind"], string> = { local: "로컬", nas: "NAS (마운트한 폴더)", s3: "S3 호환" };
export const STORAGE_STATE: Record<StorageBackendInfo["state"], [string, "ok" | "err" | "muted"]> = {
  ok: ["연결됨", "ok"],
  error: ["연결 안 됨", "err"],
  unknown: ["아직 확인 안 함", "muted"],
};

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

function duration(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d > 0 ? `${d}일 ${h}시간` : h > 0 ? `${h}시간 ${m}분` : `${m}분`;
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

const SUMMARY_TEXT = { ok: "정상", warn: "확인 필요", error: "문제 있음" } as const;
const SUMMARY_TONE = { ok: "ok", warn: "warn", error: "err" } as const;
const LEVEL_TEXT: Record<Level, string> = { error: "오류", warn: "주의", info: "안내" };
const LEVEL_TONE: Record<Level, "err" | "warn" | "info"> = { error: "err", warn: "warn", info: "info" };
const KIND_TEXT = { container: "컨테이너", systemd: "systemd 서비스", direct: "직접 실행" } as const;
const MODULE_STATE: Record<ModuleRow["state"], [string, "ok" | "err" | "muted" | "warn"]> = {
  loaded: ["켜짐", "ok"],
  failed: ["실패", "err"],
  disabled: ["꺼짐", "muted"],
  not_loaded: ["안 올라감", "warn"],
};
const STAGE_TEXT: Record<string, string> = { manifest: "module.json", files: "파일 없음", migrate: "마이그레이션", load: "불러오기" };
const INTEGRATION_STATE: Record<IntegrationStatus["state"], [string, "ok" | "err" | "warn" | "muted"]> = {
  ok: ["정상", "ok"],
  error: ["오류", "err"],
  limited: ["한도 초과 — 멈춤", "warn"],
  paused: ["멈춤", "muted"],
  no_key: ["키 없음", "warn"],
  key_unreadable: ["키를 못 읽음", "err"],
  unused: ["아직 안 씀", "muted"],
};
const PART_TEXT: Record<string, string> = { db: "DB", uploads: "업로드(영수증 등)", modules: "모듈 데이터", backups: "백업", other: "설정·기타" };

// ── 외부 API 연동 카드 ─────────────────────────────────────────

function IntegrationCard({ item, onChanged }: { item: IntegrationStatus; onChanged: () => void }) {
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
        setError(typeof json.error === "string" ? json.error : "저장하지 못했습니다.");
        return false;
      }
      if (json.data && json.data.ok === false) setError(json.data.error ?? "연결하지 못했습니다.");
      else setMessage(ok);
      onChanged();
      return true;
    } catch {
      setError("서버에 연결하지 못했습니다.");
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
      setError("한도는 0 이상의 정수로 적거나, 비워서 \"한도 없음\"으로 두세요.");
      return;
    }
    void call(`/admin/integrations/${item.id}`, { method: "PATCH", body: JSON.stringify({ limit, period }) }, "한도를 저장했습니다.");
  };

  const saveKey = async (e: FormEvent) => {
    e.preventDefault();
    const done = await call(`/admin/integrations/${item.id}/key`, { method: "PUT", body: JSON.stringify({ key: keyValue }) }, "키를 저장했습니다. (다시 보여 주지 않습니다)");
    setKeyValue("");
    if (done) setKeyOpen(false);
  };

  const [stateText, stateTone] = INTEGRATION_STATE[item.state];
  const limitLabel = item.limit.count === null ? "한도 없음" : `${item.limit.period === "day" ? "하루" : "한 달"} ${item.limit.count}회`;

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
        <Row label="쓰는 곳">{item.usedBy}</Row>
        <Row label="이번 기간 요청">
          {item.usage.requests}회 <span className="admin-status-muted">({item.usage.periodStart}부터, 한도: {limitLabel}{item.limit.isDefault ? " · 기본값" : ""})</span>
        </Row>
        <Row label="오늘 요청">{item.usage.today}회 · 실패 {item.usage.failures} · 보내지 않음 {item.usage.blocked}</Row>
        <Row label="마지막 성공">{when(item.lastSuccessAt)}</Row>
        {item.lastError && <Row label="마지막 오류"><span className="admin-status-err-text">{item.lastError}</span></Row>}
        <Row label="API 키">
          {item.keyMode === "none" ? (
            <span className="admin-status-muted">필요 없음</span>
          ) : item.key.set ? (
            <>
              <code>{item.key.hint ?? "••••"}</code>{" "}
              <span className="admin-status-muted">({when(item.key.updatedAt)} 저장{item.key.readable ? "" : " · 읽지 못함 — 다시 넣어 주세요"})</span>
            </>
          ) : (
            <span className={item.keyMode === "required" ? "admin-status-err-text" : "admin-status-muted"}>없음{item.keyMode === "required" ? " (필요)" : ""}</span>
          )}
        </Row>
      </dl>

      <form className="admin-status-limit-form" onSubmit={saveLimit}>
        <FormField label="요청 한도 (비우면 한도 없음)" htmlFor={`limit-${item.id}`}>
          <Input id={`limit-${item.id}`} inputMode="numeric" value={limitText} placeholder="한도 없음"
            onChange={(e) => setLimitText(e.target.value)} disabled={busy} />
        </FormField>
        <FormField label="기간 (UTC)" htmlFor={`period-${item.id}`}>
          <Select id={`period-${item.id}`} value={period} disabled={busy}
            options={[{ value: "day", label: "하루" }, { value: "month", label: "한 달" }]}
            onChange={(e) => setPeriod(e.target.value === "day" ? "day" : "month")} />
        </FormField>
        <Button size="sm" type="submit" disabled={busy}>한도 저장</Button>
      </form>

      <div className="admin-status-actions">
        <Button size="sm" type="button" disabled={busy}
          onClick={() => void call(`/admin/integrations/${item.id}`, { method: "PATCH", body: JSON.stringify({ paused: !item.paused }) }, item.paused ? "다시 켰습니다." : "멈췄습니다. 이 연동만 요청하지 않습니다.")}>
          {item.paused ? "다시 켜기" : "멈추기"}
        </Button>
        {item.keyMode !== "none" && (
          <Button size="sm" type="button" disabled={busy} onClick={() => { setKeyValue(""); setKeyOpen(true); }}>
            {item.key.set ? "키 바꾸기" : "키 넣기"}
          </Button>
        )}
        {item.keyMode !== "none" && item.key.set && (
          <Button size="sm" variant="ghost" type="button" disabled={busy}
            onClick={() => void call(`/admin/integrations/${item.id}/key`, { method: "DELETE" }, "키를 지웠습니다.")}>
            키 지우기
          </Button>
        )}
        {item.canCheck && (
          <Button size="sm" variant="ghost" type="button" disabled={busy || item.paused}
            title="제공자에게 가벼운 요청을 하나 보냅니다 (요청 수에 들어감)"
            onClick={() => void call(`/admin/integrations/${item.id}/check`, { method: "POST", body: "{}" }, "연결됐습니다.")}>
            연결 확인
          </Button>
        )}
        {item.homepage && <a className="admin-status-link" href={item.homepage} target="_blank" rel="noreferrer">제공자 사이트 ↗</a>}
      </div>
      {message && <p className="admin-status-ok-text" role="status">{message}</p>}
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}

      <Modal open={keyOpen} onClose={() => { setKeyOpen(false); setKeyValue(""); }} title={`${item.name} API 키`} size="sm">
        <form onSubmit={(e) => void saveKey(e)} style={{ display: "grid", gap: 12 }}>
          <FormField label="새 API 키" helpText="저장한 키는 다시 보여 주지 않습니다 (끝자리만 표시). DB에는 암호화해 넣습니다.">
            <Input type="password" autoComplete="off" value={keyValue} onChange={(e) => setKeyValue(e.target.value)} autoFocus />
          </FormField>
          <div className="admin-modal-actions">
            <Button size="sm" type="button" onClick={() => { setKeyOpen(false); setKeyValue(""); }}>취소</Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy || keyValue.trim() === ""} loading={busy}>저장</Button>
          </div>
        </form>
      </Modal>
    </li>
  );
}

// ── 패널 ──────────────────────────────────────────────────────

export function AdminStatusPanel() {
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
      setError(typeof json.error === "string" ? json.error : `상태를 불러오지 못했습니다 (HTTP ${res.status}).`);
    } catch {
      setError("서버에 연결하지 못했습니다.");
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
        <p className="admin-kicker">관리 상태</p>
        <h1 className="admin-content-title" id="admin-title">서버 상태</h1>
      </div>
      <div className="admin-status-actions">
        {report && <Pill tone={SUMMARY_TONE[report.summary.level]}>{SUMMARY_TEXT[report.summary.level]}</Pill>}
        <Button size="sm" type="button" onClick={() => void load()} disabled={loading} loading={loading}>다시 확인</Button>
      </div>
    </div>
  );

  if (!report) {
    return (
      <>
        {header}
        {loading && !error && <p className="admin-status-muted">상태를 모으는 중…</p>}
        {error && (
          <div className="admin-status-problem admin-status-problem-error" role="alert">
            <strong>관리 상태를 불러오지 못했습니다.</strong>
            <p>{error}</p>
            {health && (
              <p>
                공개 상태(/health): 서버 {health.mode} · DB {health.db.status}{health.db.code ? ` (${health.db.code})` : ""}
                {health.error ? ` · ${health.error.message}` : ""}.{" "}
                {health.db.status === "error" && "DB에 연결되지 않아 관리자 확인을 할 수 없습니다. DB를 다시 켜면 저절로 돌아옵니다."}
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
      {error && <p className="admin-status-err-text" role="alert">다시 확인하지 못했습니다: {error} (아래는 {when(r.generatedAt)} 기준)</p>}

      {/* 문제 목록 */}
      <section aria-label="문제 목록" className="admin-status-problems">
        {r.summary.problems.length === 0 && <div className="admin-status-problem admin-status-problem-ok">문제가 없습니다.</div>}
        {r.summary.problems.map((p, i) => (
          <div key={`${p.area}-${i}`} className={`admin-status-problem admin-status-problem-${p.level}`}>
            <Pill tone={LEVEL_TONE[p.level]}>{LEVEL_TEXT[p.level]}</Pill>
            <div>
              <strong>{p.message}</strong>
              {p.hint && <p>{p.hint}</p>}
            </div>
          </div>
        ))}
      </section>

      <div className="admin-status-grid">
        <section className="admin-status-card" aria-label="앱">
          <p className="admin-status-card-title">앱</p>
          <dl className="admin-status-rows">
            <Row label="버전">{r.app.version}{r.app.release ? <span className="admin-status-muted"> · 묶음 {r.app.release["id"] ?? ""}</span> : null}</Row>
            {r.app.release?.["commit"] && <Row label="커밋">{r.app.release["commit"]}</Row>}
            <Row label="실행 모드">{r.app.nodeEnv === "production" ? "운영" : `개발 (${r.app.nodeEnv})`}</Row>
            <Row label="Node.js">{r.app.node} · {r.app.platform}</Row>
            <Row label="시작">{when(r.app.startedAt)} <span className="admin-status-muted">({duration(r.app.uptimeSec)} 째)</span></Row>
          </dl>
        </section>

        <section className="admin-status-card" aria-label="실행 환경">
          <p className="admin-status-card-title">실행 환경</p>
          <dl className="admin-status-rows">
            <Row label="실행 방식">{KIND_TEXT[r.runtime.kind.kind]}{r.runtime.kind.platform ? ` (${r.runtime.kind.platform})` : ""} <span className="admin-status-muted">— {r.runtime.kind.reason}</span></Row>
            <Row label="실행 사용자">
              {r.runtime.user.name ?? "(이름 없음)"}{r.runtime.user.uid !== null ? ` (uid ${r.runtime.user.uid})` : ""}{" "}
              {r.runtime.user.isRoot === true ? <Pill tone="warn">root</Pill> : r.runtime.user.isRoot === false ? <Pill tone="ok">root 아님</Pill> : <span className="admin-status-muted">(Windows — root 여부 해당 없음)</span>}
            </Row>
            <Row label="듣는 주소">{r.runtime.listen ? <code>{r.runtime.listen.address}:{r.runtime.listen.port}</code> : "—"}</Row>
            <Row label="주소 설정">{r.runtime.host.value} <span className="admin-status-muted">({r.runtime.host.source})</span> · 포트 {r.runtime.port.value} <span className="admin-status-muted">({r.runtime.port.source})</span></Row>
            <Row label="프록시 신뢰">{r.runtime.trustProxy.value} <span className="admin-status-muted">({r.runtime.trustProxy.source})</span></Row>
          </dl>
        </section>

        <section className="admin-status-card" aria-label="데이터 폴더">
          <p className="admin-status-card-title">데이터 폴더</p>
          <dl className="admin-status-rows">
            <Row label="위치"><code className="admin-status-path">{r.dataDir.path}</code> <span className="admin-status-muted">({r.dataDir.source})</span></Row>
            <Row label="쓰기">
              {r.dataDir.writable ? <Pill tone="ok">쓸 수 있음</Pill> : <Pill tone="err">쓸 수 없음</Pill>}
              {r.dataDir.problems.map((p) => <div key={p.path} className="admin-status-err-text"><code className="admin-status-path">{p.path}</code>: {p.code} ({p.text})</div>)}
            </Row>
            <Row label="디스크">
              {disk ? <>남은 공간 {bytes(disk.availableBytes)} / 전체 {bytes(disk.totalBytes)}{usedPct !== null ? ` (${usedPct}% 사용)` : ""}</> : "알 수 없음"}
              {usedPct !== null && <div className="admin-status-bar" aria-hidden="true"><span style={{ width: `${usedPct}%` }} className={usedPct > 95 ? "is-err" : usedPct > 85 ? "is-warn" : ""} /></div>}
            </Row>
            <Row label="Fieldstack 데이터">
              {bytes(r.dataDir.usage.totalBytes)} · 파일 {r.dataDir.usage.files}개{r.dataDir.usage.partial ? " (일부만 셈)" : ""}
              <div className="admin-status-muted">{r.dataDir.usage.parts.map((p) => `${PART_TEXT[p.name] ?? p.name} ${bytes(p.bytes)}`).join(" · ")}</div>
            </Row>
          </dl>
        </section>

        <section className="admin-status-card" aria-label="데이터베이스">
          <p className="admin-status-card-title">데이터베이스</p>
          <dl className="admin-status-rows">
            <Row label="종류">{r.db.provider === "postgres" ? "PostgreSQL" : "SQLite"}{r.db.serverVersion ? ` ${r.db.serverVersion}` : ""}</Row>
            <Row label="연결">
              {r.db.health.status === "ok" ? <Pill tone="ok">정상{r.db.latencyMs !== null ? ` · ${r.db.latencyMs}ms` : ""}</Pill> : <Pill tone="err">{r.db.health.code ?? r.db.health.status}</Pill>}
            </Row>
            <Row label="위치">
              {loc.kind === "sqlite"
                ? <><code className="admin-status-path">{loc.file}</code> <span className="admin-status-muted">({bytes(loc.sizeBytes)})</span></>
                : <code>{loc.host}:{loc.port}/{loc.database}</code>}
            </Row>
            <Row label="마이그레이션">
              <ul className="admin-status-list">
                {r.db.migrations.map((m) => (
                  <li key={m.scope}>
                    {m.scope}: {m.applied}/{m.total}{" "}
                    {m.pending.length > 0 ? <span className="admin-status-err-text">(적용 안 됨: {m.pending.join(", ")})</span> : <span className="admin-status-muted">{m.lastAppliedAt ? `마지막 ${when(m.lastAppliedAt)}` : ""}</span>}
                  </li>
                ))}
              </ul>
            </Row>
          </dl>
        </section>

        <section className="admin-status-card" aria-label="최근 백업">
          <p className="admin-status-card-title">최근 백업</p>
          <dl className="admin-status-rows">
            <Row label="마지막 성공">
              {r.backups.lastSuccess
                ? <>{when(r.backups.lastSuccess.finishedAt)} · {bytes(r.backups.lastSuccess.sizeBytes)} · 첨부 {r.backups.lastSuccess.files ?? 0}개</>
                : <Pill tone="warn">아직 없음</Pill>}
            </Row>
            {r.backups.lastFailure && (
              <Row label="마지막 실패">
                <span className="admin-status-err-text">{when(r.backups.lastFailure.finishedAt)} · {r.backups.lastFailure.message}</span>
              </Row>
            )}
            {r.backups.running && <Row label="진행 중"><Pill tone="info">{r.backups.running.step}</Pill></Row>}
            <Row label="예약">
              {r.backups.schedule.enabled
                ? <><code>{r.backups.schedule.cron}</code> ({r.backups.schedule.timezone}) · 다음 {when(r.backups.schedule.nextRun)}</>
                : <Pill tone="warn">꺼짐</Pill>}
            </Row>
            <Row label="보관">최근 {r.backups.retention.keepLast}개{r.backups.retention.maxAgeDays ? ` · ${r.backups.retention.maxAgeDays}일 넘은 것 지움` : ""}</Row>
            <Row label="폴더"><code>{r.backups.folder}</code> <span className="admin-status-muted">({r.backups.folderSource}{r.backups.sameDiskAsData ? " · 데이터와 같은 디스크" : ""})</span></Row>
          </dl>
          {r.backups.recent.length === 0
            ? <p className="admin-status-muted">백업 파일이 없습니다.</p>
            : (
              <ul className="admin-status-list">
                {r.backups.recent.map((b) => (
                  <li key={b.name}>
                    <code>{b.name}</code> · {when(b.modifiedAt)} · {bytes(b.sizeBytes)}
                    {!b.verified && <> <Pill tone="warn">기록 없음</Pill></>}
                  </li>
                ))}
              </ul>
            )}
          <p className="admin-status-muted">{r.backups.note}</p>
        </section>

        <section className="admin-status-card" aria-label="외부 연결">
          <p className="admin-status-card-title">외부 연결 · 공유</p>
          <dl className="admin-status-rows">
            <Row label="Cloudflare 터널">
              {r.tunnel.running ? <Pill tone="warn">켜짐 (인터넷 공개)</Pill> : <Pill tone="muted">꺼짐</Pill>}{" "}
              <span className="admin-status-muted">토큰 {r.tunnel.hasToken ? "저장됨 (표시 안 함)" : "없음"} · cloudflared {r.tunnel.binaryInstalled === null ? "알 수 없음" : r.tunnel.binaryInstalled ? "있음" : "없음"}</span>
            </Row>
            <Row label="공유 링크">
              <Switch checked={r.sharing.enabled} disabled={shareBusy} onChange={(v) => void toggleShare(v)} label={r.sharing.enabled ? "켜짐" : "꺼짐"} />
              {!r.sharing.domainConfigured && <div className="admin-status-muted">PUBLIC_URL이 없어 공유 주소를 만들 수 없습니다.</div>}
            </Row>
          </dl>
        </section>
      </div>

      <section aria-label="저장소" className="admin-status-card">
        <p className="admin-status-card-title">파일 저장소</p>
        <p className="admin-status-muted">{r.storage.note}</p>
        {r.storage.error && <p className="admin-status-err-text">{r.storage.error}</p>}
        <div className="admin-table-wrap admin-status-table-wrap">
          <table className="admin-table admin-status-table">
            <thead>
              <tr><th>저장소</th><th>연결·쓰기</th><th>위치</th><th>파일</th><th>이유·마지막 확인</th></tr>
            </thead>
            <tbody>
              {r.storage.items.map((b) => {
                const [text, tone] = STORAGE_STATE[b.state];
                return (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.name}</strong> <span className="admin-status-muted">{STORAGE_KIND_TEXT[b.kind]}</span>
                      {b.isDefault && <> <Pill tone="info">기본</Pill></>}
                    </td>
                    <td><Pill tone={tone}>{text}</Pill></td>
                    <td><code className="admin-status-path">{b.location}</code></td>
                    <td>{b.files}개{b.bytes > 0 ? ` · ${bytes(b.bytes)}` : ""}</td>
                    <td>
                      {b.state === "error" && b.lastError && <div className="admin-status-err-text">{b.lastError}</div>}
                      <span className="admin-status-muted">{b.kind === "s3" ? "마지막 작업·시험" : "방금 시험"}: {when(b.lastCheckedAt)}{b.lastOkAt ? ` · 마지막 정상 ${when(b.lastOkAt)}` : ""}</span>
                    </td>
                  </tr>
                );
              })}
              {r.storage.items.length === 0 && <tr><td colSpan={5} className="admin-status-muted">저장소 정보가 없습니다.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-label="모듈" className="admin-status-card">
        <p className="admin-status-card-title">모듈</p>
        <p className="admin-status-muted">{r.moduleNote}</p>
        <div className="admin-table-wrap admin-status-table-wrap">
          <table className="admin-table admin-status-table">
            <thead>
              <tr><th>모듈</th><th>상태</th><th>이유·참고</th><th>사용자 끔</th><th>마이그레이션</th></tr>
            </thead>
            <tbody>
              {r.modules.map((m) => {
                const [text, tone] = MODULE_STATE[m.state];
                return (
                  <tr key={m.folder}>
                    <td><strong>{m.name}</strong> <span className="admin-status-muted">v{m.version}</span></td>
                    <td><Pill tone={tone}>{text}</Pill></td>
                    <td>
                      {m.failure && <span className="admin-status-err-text">[{STAGE_TEXT[m.failure.stage] ?? m.failure.stage}] {m.failure.message}</span>}
                      {m.missingDependencies.length > 0 && <div className="admin-status-err-text">필요한 모듈 없음: {m.missingDependencies.join(", ")}</div>}
                      {!m.failure && m.state === "disabled" && <span className="admin-status-muted">module.json에서 꺼짐 — 데이터는 남아 있음</span>}
                      {!m.failure && m.state === "not_loaded" && <span className="admin-status-muted">켜져 있지만 API 경로가 없거나 아직 안 올라감</span>}
                    </td>
                    <td>{m.usersDisabled > 0 ? `${m.usersDisabled}명` : "—"}</td>
                    <td>{m.migrations.total === 0 ? "—" : `${m.migrations.applied}/${m.migrations.total}`}</td>
                  </tr>
                );
              })}
              {r.modules.length === 0 && <tr><td colSpan={5} className="admin-status-muted">모듈 폴더에 모듈이 없습니다.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-label="외부 API 연동" className="admin-status-section">
        <div>
          <p className="admin-status-card-title">외부 API 연동</p>
          <p className="admin-status-muted">{r.integrations.note} 키 암호화: {r.integrations.keySource === "env" ? "환경변수 FIELDSTACK_SECRET_KEY" : r.integrations.keySource === "file" ? "데이터 폴더 secret.key (백업에 꼭 포함)" : "아직 저장한 키 없음"}.</p>
        </div>
        <ul className="admin-status-integrations">
          {r.integrations.items.map((it) => <IntegrationCard key={it.id} item={it} onChanged={() => void load()} />)}
        </ul>
      </section>

      <details className="admin-status-card">
        <summary className="admin-status-card-title">서버 설정과 출처 (웹에서 못 바꾸는 값 — 비밀값은 가림)</summary>
        <div className="admin-table-wrap admin-status-table-wrap">
          <table className="admin-table admin-status-table">
            <thead><tr><th>항목</th><th>값</th><th>출처</th><th>바꾸는 곳</th></tr></thead>
            <tbody>
              {r.settings.map((s) => (
                <tr key={s.key}>
                  <td>{s.key}</td>
                  <td><code className="admin-status-path">{s.value}</code></td>
                  <td>{s.source === "env" ? "환경변수" : s.source === "file" ? "설정 파일" : "기본값"}</td>
                  <td className="admin-status-muted">{s.envName}{s.fileKey ? ` · 설정 파일 ${s.fileKey}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      <p className="admin-status-muted">기준 시각 {when(r.generatedAt)}</p>
    </>
  );
}
