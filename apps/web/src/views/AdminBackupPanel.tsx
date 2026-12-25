import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { Button, Checkbox, FormField, Input, Modal, Select, Switch } from "@fieldstack/controls";

import { apiFetch } from "../lib/apiFetch";
import { bytes, Pill, Row, when } from "./AdminStatusPanel";

// ─── 백업·복원 (단계 12) ────────────────────────────────────────────────────────
// 지금 백업 · 예약·보관 설정 · 백업 목록(받기·복원) · 기록.
// 복원은 언제나 미리보기를 먼저 보여 주고(아무것도 바꾸지 않음), 막힌 항목이 없을 때만
// PIN과 백업 이름 확인을 받아 실행한다. 실행하면 서버가 복원 전 자동 백업 → 앱을 멈추고 복원 → 다시 시작한다.
// 서버는 비밀값(JWT 키·DB 비밀번호·S3 키·secret.key 내용)을 보내지 않는다.

type Attachments = "auto" | "original" | "local";

interface Settings {
  schedule: { enabled: boolean; cron: string; timezone: string };
  retention: { keepLast: number; maxAgeDays: number | null };
  includeSecretKey: boolean;
}
interface Sidecar {
  id: string; createdAt: string; finishedAt: string; trigger: string; sizeBytes: number; archiveSha256: string;
  appVersion: string; dbProvider: "sqlite" | "postgres"; files: number; fileBytes: number; tableRows: number;
  missingFiles: number; warnings: string[];
}
interface BackupItem { name: string; sizeBytes: number; modifiedAt: string; sidecar: Sidecar | null }
interface HistoryEntry {
  id: string; type: "backup" | "restore"; trigger: string; status: "ok" | "failed";
  startedAt: string; finishedAt: string; file: string | null; sizeBytes: number | null; files: number | null;
  error: { code: string; message: string; hint: string } | null; warnings: string[]; pruned: string[];
}
interface Job { kind: "backup" | "restore"; trigger: string; startedAt: string; step: string; file: string | null }
interface Overview {
  dir: string; settings: Settings; nextRun: string | null; running: Job | null;
  list: BackupItem[]; history: HistoryEntry[]; lastSuccess: HistoryEntry | null; lastAttempt: HistoryEntry | null;
  keySource: string;
}
interface Check { level: "ok" | "info" | "warn" | "block"; title: string; detail?: string }
interface BackendPlan {
  id: string; kind: "local" | "nas" | "s3"; name: string; location: string; files: number; bytes: number;
  restoreTo: "original" | "local"; reachable: boolean; reason: string | null; write: number; same: number; conflict: number;
}
interface Plan {
  file: string; blocked: boolean; checks: Check[];
  backup: {
    id: string; createdAt: string; trigger: string; appVersion: string; provider: string;
    tables: { name: string; rows: number }[]; totals: { files: number; fileBytes: number; tableRows: number };
    keys: { name: string; included: boolean; ifMissing: string }[]; missingFiles: number;
  } | null;
  provider: string;
  target: { dataDir: string; db: string; installed: boolean; existingUsers: number | null; existingTables: number | null };
  backends: BackendPlan[]; pendingMigrations: number; keyIncluded: boolean; keyMatches: boolean | null; needsPreBackup: boolean;
}

const TRIGGER_TEXT: Record<string, string> = {
  manual: "직접", scheduled: "예약", cli: "명령줄", "pre-restore": "복원 전 자동", "cli-restore": "명령줄 복원", "admin-restore": "관리자 복원",
};
const CHECK_TONE: Record<Check["level"], "ok" | "info" | "warn" | "err"> = { ok: "ok", info: "info", warn: "warn", block: "err" };
const CHECK_TEXT: Record<Check["level"], string> = { ok: "통과", info: "안내", warn: "주의", block: "막힘" };
const KIND_TEXT: Record<BackendPlan["kind"], string> = { local: "로컬", nas: "NAS", s3: "S3 호환" };
const ATTACH_OPTIONS = [
  { value: "auto", label: "자동 — 원래 저장소에 되살리고, 닿지 않는 저장소는 로컬로" },
  { value: "original", label: "원래 저장소에만 (닿지 않으면 복원하지 않음)" },
  { value: "local", label: "모두 로컬 저장소로 (NAS·S3 설정 없이 옮길 때)" },
];

async function callApi<T>(path: string, init: RequestInit = {}): Promise<{ ok: true; data: T } | { ok: false; error: string; data?: T }> {
  try {
    const res = await apiFetch(path, { ...init, headers: { "Content-Type": "application/json" } });
    const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: unknown; hint?: unknown };
    if (!res.ok || !json.success) {
      const msg = typeof json.error === "string" ? json.error : `요청 실패 (HTTP ${res.status})`;
      return { ok: false, error: typeof json.hint === "string" && json.hint ? `${msg} ${json.hint}` : msg, data: json.data };
    }
    return { ok: true, data: json.data as T };
  } catch {
    return { ok: false, error: "서버에 연결하지 못했습니다." };
  }
}

// ── 복원 미리보기 · 실행 ────────────────────────────────────────

function RestoreModal({ name, onClose }: { name: string; onClose: () => void }) {
  const [attachments, setAttachments] = useState<Attachments>("auto");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [started, setStarted] = useState(false);

  const loadPreview = useCallback(async (mode: Attachments) => {
    setBusy(true);
    setError(null);
    setPlan(null);
    const r = await callApi<Plan>(`/admin/backups/${encodeURIComponent(name)}/preview`, { method: "POST", body: JSON.stringify({ attachments: mode }) });
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setPlan(r.data);
  }, [name]);

  useEffect(() => { void loadPreview(attachments); }, [attachments, loadPreview]);

  // 복원을 시작하면 서버가 앱을 다시 시작한다 → 준비될 때까지 기다렸다가 다시 로그인
  useEffect(() => {
    if (!started) return;
    let stop = false;
    const tick = async () => {
      try {
        const res = await fetch("/setup/status");
        const json = (await res.json()) as { data?: { state?: string } };
        if (json.data?.state === "ready") {
          sessionStorage.clear();
          window.location.href = "/";
          return;
        }
      } catch { /* 다시 시작하는 동안은 연결이 끊길 수 있음 */ }
      if (!stop) window.setTimeout(() => void tick(), 1500);
    };
    const t = window.setTimeout(() => void tick(), 1500);
    return () => { stop = true; window.clearTimeout(t); };
  }, [started]);

  const run = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const r = await callApi<{ started: boolean; plan: Plan }>(`/admin/backups/${encodeURIComponent(name)}/restore`, {
      method: "POST",
      // 관리자 PIN은 서버가 물어본다 (apiFetch가 PIN 창을 띄우고 다시 보냄, 5분 안에 맞혔으면 안 물음)
      body: JSON.stringify({ attachments, confirm }),
    });
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setStarted(true);
  };

  if (started) {
    return (
      <Modal open onClose={() => undefined} title="복원하는 중" size="md">
        <p role="status">
          복원 전 자동 백업을 만들고, 앱을 잠깐 멈춘 뒤 복원합니다. 끝나면 로그인 화면으로 넘어갑니다 (다시 로그인하세요).
          결과는 이 화면의 기록에 남습니다.
        </p>
      </Modal>
    );
  }

  const keyText = !plan ? "" : plan.keyIncluded
    ? "백업에 secret.key가 들어 있습니다."
    : plan.keyMatches === true ? "이 서버의 secret.key가 백업 때와 같습니다."
    : plan.keyMatches === false ? "이 서버의 secret.key가 백업 때와 다릅니다 — 저장된 S3 키·외부 API 키를 다시 넣어야 합니다."
    : "백업 때 secret.key가 없었습니다.";

  return (
    <Modal open onClose={onClose} title={`복원 미리보기 — ${name}`} size="lg">
      <div className="admin-storage-form">
        <FormField label="첨부 파일 되살릴 곳">
          <Select options={ATTACH_OPTIONS} value={attachments} onChange={(e) => setAttachments(e.target.value as Attachments)} disabled={busy} />
        </FormField>
        {busy && !plan && <p className="admin-status-muted">미리보기를 만드는 중… (묶음 전체를 읽고 해시를 확인합니다)</p>}
        {error && <p className="admin-status-err-text" role="alert">{error}</p>}
        {plan && (
          <>
            <div className="admin-storage-preview">
              {plan.backup && (
                <p>
                  {when(plan.backup.createdAt)} · {TRIGGER_TEXT[plan.backup.trigger] ?? plan.backup.trigger} · 앱 {plan.backup.appVersion} · {plan.backup.provider}
                  {" "}· 표 {plan.backup.tables.length}개 {plan.backup.totals.tableRows}행 · 첨부 {plan.backup.totals.files}개 ({bytes(plan.backup.totals.fileBytes)})
                </p>
              )}
              <p>되살릴 곳: <code className="admin-status-path">{plan.target.db}</code> · 데이터 폴더 <code className="admin-status-path">{plan.target.dataDir}</code></p>
              <p>
                {plan.target.existingTables
                  ? <>지금 DB의 데이터(사용자 {plan.target.existingUsers ?? "?"}명)는 백업 내용으로 <strong>바뀝니다</strong>. {plan.needsPreBackup ? "바꾸기 전에 지금 상태를 자동으로 백업합니다." : ""}</>
                  : "지금 DB는 비어 있습니다."}
              </p>
              <p>{keyText}</p>
              {plan.pendingMigrations > 0 && <p>복원 뒤 이 버전의 마이그레이션 {plan.pendingMigrations}개를 더 적용합니다.</p>}
            </div>
            <ul className="admin-status-list" aria-label="복원 전 확인">
              {plan.checks.map((c, i) => (
                <li key={`${c.title}-${i}`}>
                  <Pill tone={CHECK_TONE[c.level]}>{CHECK_TEXT[c.level]}</Pill> {c.title}
                  {c.detail && <span className="admin-status-muted"> — {c.detail}</span>}
                </li>
              ))}
            </ul>
            {plan.backends.length > 0 && (
              <div className="admin-table-wrap admin-status-table-wrap">
                <table className="admin-table admin-status-table">
                  <thead><tr><th>저장소</th><th>파일</th><th>되살릴 곳</th><th>쓰기 / 같음 / 충돌</th></tr></thead>
                  <tbody>
                    {plan.backends.map((b) => (
                      <tr key={b.id}>
                        <td>{b.name} ({KIND_TEXT[b.kind]})<br /><code className="admin-status-path">{b.location}</code>{!b.reachable && <span className="admin-status-err-text"> 닿지 않음{b.reason ? `: ${b.reason}` : ""}</span>}</td>
                        <td>{b.files}개 · {bytes(b.bytes)}</td>
                        <td>{b.restoreTo === "local" ? "로컬" : "원래 저장소"}</td>
                        <td>{b.write} / {b.same} / {b.conflict > 0 ? <span className="admin-status-err-text">{b.conflict}</span> : 0}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {plan.blocked ? (
              <p className="admin-status-err-text" role="alert">막힌 항목이 있어 복원할 수 없습니다. 위 내용을 해결하고 미리보기를 다시 여세요.</p>
            ) : (
              <form className="admin-storage-form" onSubmit={(e) => void run(e)}>
                <FormField label="확인: 백업 파일 이름을 그대로 입력" helpText={name}>
                  <Input autoComplete="off" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
                </FormField>
                <p className="admin-help-text">복원을 누르면 관리자 PIN을 묻습니다 (5분 안에 맞혔으면 묻지 않음).</p>
                <div className="admin-status-actions">
                  <Button size="sm" type="button" onClick={onClose}>닫기</Button>
                  <Button size="sm" variant="danger" type="submit" disabled={busy || confirm !== name} loading={busy}>이 백업으로 복원</Button>
                </div>
              </form>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

// ── 예약·보관 설정 ──────────────────────────────────────────────

function SettingsForm({ o, onSaved }: { o: Overview; onSaved: (o: Overview) => void }) {
  const [form, setForm] = useState(() => ({
    enabled: o.settings.schedule.enabled,
    cron: o.settings.schedule.cron,
    timezone: o.settings.schedule.timezone,
    keepLast: String(o.settings.retention.keepLast),
    maxAgeDays: o.settings.retention.maxAgeDays === null ? "" : String(o.settings.retention.maxAgeDays),
    includeSecretKey: o.settings.includeSecretKey,
  }));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    const r = await callApi<Overview>("/admin/backups/settings", {
      method: "PUT",
      body: JSON.stringify({
        schedule: { enabled: form.enabled, cron: form.cron, timezone: form.timezone },
        retention: { keepLast: Number(form.keepLast), maxAgeDays: form.maxAgeDays.trim() === "" ? null : Number(form.maxAgeDays) },
        includeSecretKey: form.includeSecretKey,
      }),
    });
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setSaved(true);
    onSaved(r.data);
  };

  return (
    <form className="admin-storage-form" onSubmit={(e) => void save(e)}>
      <Switch checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} label="예약 백업 켜기" />
      <FormField label="예약 시간 (cron, 분 시 일 월 요일)" helpText="기본 30 3 * * * = 매일 03:30">
        <Input value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} />
      </FormField>
      <FormField label="시간대"><Input value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} /></FormField>
      <FormField label="보관 개수" helpText="성공한 백업만 셉니다. 실패한 백업 때문에 좋은 백업을 지우지 않습니다.">
        <Input type="number" min={1} max={1000} value={form.keepLast} onChange={(e) => setForm({ ...form, keepLast: e.target.value })} />
      </FormField>
      <FormField label="보관 기간 (일, 비우면 개수만)" helpText="가장 최근 성공한 백업은 기간이 지나도 남깁니다.">
        <Input type="number" min={1} max={3650} value={form.maxAgeDays} onChange={(e) => setForm({ ...form, maxAgeDays: e.target.value })} />
      </FormField>
      <Checkbox
        label="secret.key를 백업에 넣기 (권장하지 않음)"
        checked={form.includeSecretKey}
        onChange={(e) => setForm({ ...form, includeSecretKey: e.target.checked })}
      />
      <p className="admin-status-muted">
        기본은 넣지 않습니다. 넣으면 백업 파일 하나만 있어도 저장된 S3 키·외부 API 키를 풀 수 있습니다.
        넣지 않으면 secret.key를 따로 안전한 곳에 보관하세요 (없으면 복원 뒤 그 키들만 다시 넣으면 됩니다).
      </p>
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}
      {saved && <p className="admin-status-ok-text" role="status">저장했습니다.</p>}
      <div className="admin-status-actions">
        <Button size="sm" variant="primary" type="submit" disabled={busy} loading={busy}>설정 저장</Button>
      </div>
    </form>
  );
}

// ── 패널 ───────────────────────────────────────────────────────

export function AdminBackupPanel() {
  const [o, setO] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [restoreName, setRestoreName] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const load = useCallback(async () => {
    const r = await callApi<Overview>("/admin/backups");
    if (!r.ok) { setError(r.error); return; }
    setError(null);
    setO(r.data);
  }, []);

  useEffect(() => { void load(); }, [load]);

  // 진행 중이면 1초마다 다시 읽기
  useEffect(() => {
    if (!o?.running) return;
    timer.current = window.setTimeout(() => void load(), 1000);
    return () => { if (timer.current) window.clearTimeout(timer.current); };
  }, [o, load]);

  const backupNow = async () => {
    setActionError(null);
    const r = await callApi<Overview>("/admin/backups", { method: "POST" });
    if (!r.ok) { setActionError(r.error); return; }
    setO(r.data);
  };

  const download = async (name: string) => {
    setActionError(null);
    try {
      const res = await apiFetch(`/admin/backups/${encodeURIComponent(name)}/download`);
      if (res.status === 403 && res.headers.get("x-admin-pin")) {
        setActionError("관리자 PIN을 넣지 않아 받지 않았습니다.");
        return;
      }
      if (!res.ok) { setActionError(`받지 못했습니다 (HTTP ${res.status}).`); return; }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      setActionError("서버에 연결하지 못했습니다.");
    }
  };

  if (!o) {
    return (
      <>
        <div className="admin-content-header"><h1 className="admin-content-title">백업</h1></div>
        {error ? <p className="admin-status-err-text" role="alert">{error}</p> : <p className="admin-status-muted">불러오는 중…</p>}
      </>
    );
  }

  const last = o.lastAttempt;
  return (
    <>
      <div className="admin-content-header">
        <h1 className="admin-content-title">백업</h1>
        <Button size="sm" variant="primary" type="button" disabled={o.running !== null} loading={o.running?.kind === "backup"} onClick={() => void backupNow()}>
          지금 백업
        </Button>
      </div>
      {actionError && <p className="admin-status-err-text" role="alert">{actionError}</p>}

      <div className="admin-status-grid">
        <section className="admin-status-card" aria-label="백업 상태">
          <p className="admin-status-card-title">상태</p>
          <dl className="admin-status-rows">
            <Row label="진행 중">{o.running ? <Pill tone="info">{o.running.kind === "backup" ? "백업" : "복원"} · {o.running.step}</Pill> : <span className="admin-status-muted">없음</span>}</Row>
            <Row label="마지막 성공">{o.lastSuccess ? <>{when(o.lastSuccess.finishedAt)} · {bytes(o.lastSuccess.sizeBytes)}</> : <Pill tone="warn">아직 없음</Pill>}</Row>
            {last && last.status === "failed" && last.error && (
              <Row label="마지막 실패"><span className="admin-status-err-text">{when(last.finishedAt)} · {last.error.message}</span><br /><span className="admin-status-muted">{last.error.hint}</span></Row>
            )}
            <Row label="다음 예약">{o.settings.schedule.enabled ? when(o.nextRun) : <Pill tone="warn">꺼짐</Pill>}</Row>
            <Row label="폴더"><code className="admin-status-path">{o.dir}</code></Row>
            <Row label="secret.key">{o.settings.includeSecretKey ? <Pill tone="warn">백업에 넣음</Pill> : <>넣지 않음 — 따로 보관 ({o.keySource})</>}</Row>
          </dl>
          <p className="admin-status-muted">
            백업에는 DB 전체, 모든 저장소(로컬·NAS·S3)의 첨부 내용과 SHA-256, 설정(비밀값 뺌)이 들어갑니다.
            JWT 키·DB 비밀번호·터널 토큰은 넣지 않습니다 — 서버 환경 설정에 따로 보관하세요.
          </p>
        </section>

        <section className="admin-status-card" aria-label="예약·보관">
          <p className="admin-status-card-title">예약 · 보관</p>
          <SettingsForm key={JSON.stringify(o.settings)} o={o} onSaved={setO} />
        </section>
      </div>

      <section className="admin-status-card admin-status-section" aria-label="백업 목록">
        <p className="admin-status-card-title">백업 목록 ({o.list.length})</p>
        {o.list.length === 0 ? <p className="admin-status-muted">아직 백업이 없습니다. "지금 백업"을 눌러 보세요.</p> : (
          <div className="admin-table-wrap admin-status-table-wrap">
            <table className="admin-table admin-status-table">
              <thead><tr><th>파일</th><th>만든 때</th><th>크기</th><th>내용</th><th /></tr></thead>
              <tbody>
                {o.list.map((b) => (
                  <tr key={b.name}>
                    <td><code className="admin-status-path">{b.name}</code></td>
                    <td>{when(b.sidecar?.finishedAt ?? b.modifiedAt)}{b.sidecar && <span className="admin-status-muted"> · {TRIGGER_TEXT[b.sidecar.trigger] ?? b.sidecar.trigger}</span>}</td>
                    <td>{bytes(b.sizeBytes)}</td>
                    <td>
                      {b.sidecar
                        ? <>{b.sidecar.dbProvider} · {b.sidecar.tableRows}행 · 첨부 {b.sidecar.files}개{b.sidecar.missingFiles > 0 && <> <Pill tone="warn">빠진 파일 {b.sidecar.missingFiles}</Pill></>}</>
                        : <Pill tone="warn">기록 없음 (보관 개수에 세지 않음)</Pill>}
                    </td>
                    <td>
                      <div className="admin-status-actions">
                        <Button size="sm" type="button" onClick={() => void download(b.name)}>받기</Button>
                        <Button size="sm" variant="ghost" type="button" disabled={o.running !== null} onClick={() => setRestoreName(b.name)}>복원…</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="admin-status-card admin-status-section" aria-label="기록">
        <p className="admin-status-card-title">기록 (최근 30개)</p>
        {o.history.length === 0 ? <p className="admin-status-muted">기록이 없습니다.</p> : (
          <ul className="admin-status-list">
            {o.history.map((h) => (
              <li key={h.id}>
                <Pill tone={h.status === "ok" ? "ok" : "err"}>{h.type === "backup" ? "백업" : "복원"} {h.status === "ok" ? "성공" : "실패"}</Pill>{" "}
                {when(h.finishedAt)} · {TRIGGER_TEXT[h.trigger] ?? h.trigger}
                {h.file && <> · <code className="admin-status-path">{h.file}</code></>}
                {h.sizeBytes !== null && <> · {bytes(h.sizeBytes)}</>}
                {h.error && <><br /><span className="admin-status-err-text">[{h.error.code}] {h.error.message}</span> <span className="admin-status-muted">{h.error.hint}</span></>}
                {h.pruned.length > 0 && <><br /><span className="admin-status-muted">보관 규칙으로 지움: {h.pruned.join(", ")}</span></>}
                {h.warnings.length > 0 && <><br /><span className="admin-status-muted">주의: {h.warnings.join(" / ")}</span></>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {restoreName && <RestoreModal name={restoreName} onClose={() => { setRestoreName(null); void load(); }} />}
    </>
  );
}
