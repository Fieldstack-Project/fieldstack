import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { Button, Checkbox, FormField, Input, Modal, PageHeader, Select, Switch } from "@fieldstack/controls";

import i18n from "../i18n";
import { apiFetch, authSession } from "../lib/apiFetch";
import { restoreStep } from "../lib/restoreWait";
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

const TRIGGERS = new Set(["manual", "scheduled", "cli", "pre-restore", "cli-restore", "admin-restore"]);
function triggerText(t: TFunction, trigger: string): string {
  return TRIGGERS.has(trigger) ? t(`adminBackup.trigger.${trigger}`) : trigger;
}
const CHECK_TONE: Record<Check["level"], "ok" | "info" | "warn" | "err"> = { ok: "ok", info: "info", warn: "warn", block: "err" };
const ATTACH_MODES: Attachments[] = ["auto", "original", "local"];

async function callApi<T>(path: string, init: RequestInit = {}): Promise<{ ok: true; data: T } | { ok: false; error: string; data?: T }> {
  try {
    const res = await apiFetch(path, { ...init, headers: { "Content-Type": "application/json" } });
    const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: unknown; hint?: unknown };
    if (!res.ok || !json.success) {
      const msg = typeof json.error === "string" ? json.error : i18n.t("adminStorage.requestFailed", { status: res.status });
      return { ok: false, error: typeof json.hint === "string" && json.hint ? `${msg} ${json.hint}` : msg, data: json.data };
    }
    return { ok: true, data: json.data as T };
  } catch {
    return { ok: false, error: i18n.t("adminStatus.serverError") };
  }
}

// ── 복원 미리보기 · 실행 ────────────────────────────────────────

function RestoreModal({ name, onClose }: { name: string; onClose: () => void }) {
  const { t } = useTranslation();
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

  // 복원이 끝날 때까지(자동 백업 → 앱 다시 시작) 기다렸다가 다시 로그인. 실패했으면 까닭을 보여 주고 그대로 둔다
  useEffect(() => {
    if (!started) return;
    let stop = false;
    const tick = async () => {
      try {
        const res = await apiFetch("/admin/backups");
        const json = (await res.json().catch(() => ({}))) as { data?: Overview };
        const step = restoreStep(res.status, json.data);
        if (stop) return;
        if (step.state === "failed") {
          setStarted(false);
          setError(step.error || t("adminBackup.failure"));
          return;
        }
        if (step.state === "done") {
          authSession.end();
          sessionStorage.clear();
          window.location.href = "/";
          return;
        }
      } catch { /* 다시 시작하는 동안은 연결이 끊길 수 있음 */ }
      if (!stop) window.setTimeout(() => void tick(), 1500);
    };
    const handle = window.setTimeout(() => void tick(), 1500);
    return () => { stop = true; window.clearTimeout(handle); };
  }, [started, t]);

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
      <Modal open dismissible={false} onClose={onClose} title={t("adminBackup.restoringTitle")} size="md">
        <p role="status">{t("adminBackup.restoringBody")}</p>
      </Modal>
    );
  }

  const keyText = !plan ? "" : plan.keyIncluded
    ? t("adminBackup.key.included")
    : plan.keyMatches === true ? t("adminBackup.key.same")
    : plan.keyMatches === false ? t("adminBackup.key.different")
    : t("adminBackup.key.none");

  return (
    <Modal open onClose={onClose} title={t("adminBackup.previewTitle", { name })} size="lg">
      <div className="admin-storage-form">
        <FormField label={t("adminBackup.attachTarget")}>
          <Select options={ATTACH_MODES.map((value) => ({ value, label: t(`adminBackup.attach.${value}`) }))} value={attachments} onChange={(e) => setAttachments(e.target.value as Attachments)} disabled={busy} />
        </FormField>
        {busy && !plan && <p className="admin-status-muted">{t("adminBackup.previewing")}</p>}
        {error && <p className="admin-status-err-text" role="alert">{error}</p>}
        {plan && (
          <>
            <div className="admin-storage-preview">
              {plan.backup && (
                <p>
                  {when(plan.backup.createdAt)} · {triggerText(t, plan.backup.trigger)} · {t("adminBackup.appVersion", { version: plan.backup.appVersion })} · {plan.backup.provider}
                  {" "}· {t("adminBackup.tables", { count: plan.backup.tables.length, rows: plan.backup.totals.tableRows })} · {t("adminBackup.attachments", { count: plan.backup.totals.files, size: bytes(plan.backup.totals.fileBytes) })}
                </p>
              )}
              <p>{t("adminBackup.restoreTo")} <code className="admin-status-path">{plan.target.db}</code> · {t("adminBackup.dataFolder")} <code className="admin-status-path">{plan.target.dataDir}</code></p>
              <p>
                {plan.target.existingTables
                  ? <>{t("adminBackup.replaceBefore", { users: plan.target.existingUsers ?? "?" })}<strong>{t("adminBackup.replaceStrong")}</strong>{t("adminBackup.replaceAfter")} {plan.needsPreBackup ? t("adminBackup.preBackup") : ""}</>
                  : t("adminBackup.dbEmpty")}
              </p>
              <p>{keyText}</p>
              {plan.pendingMigrations > 0 && <p>{t("adminBackup.pendingMigrations", { count: plan.pendingMigrations })}</p>}
            </div>
            <ul className="admin-status-list" aria-label={t("adminBackup.checksLabel")}>
              {plan.checks.map((c, i) => (
                <li key={`${c.title}-${i}`}>
                  <Pill tone={CHECK_TONE[c.level]}>{t(`adminBackup.check.${c.level}`)}</Pill> {c.title}
                  {c.detail && <span className="admin-status-muted"> — {c.detail}</span>}
                </li>
              ))}
            </ul>
            {plan.backends.length > 0 && (
              <div className="admin-table-wrap admin-status-table-wrap">
                <table className="admin-table admin-status-table">
                  <thead><tr><th>{t("adminBackup.colStorage")}</th><th>{t("adminBackup.colFiles")}</th><th>{t("adminBackup.colRestoreTo")}</th><th>{t("adminBackup.colWriteSameConflict")}</th></tr></thead>
                  <tbody>
                    {plan.backends.map((b) => (
                      <tr key={b.id}>
                        <td>{b.name} ({t(`adminBackup.kind.${b.kind}`)})<br /><code className="admin-status-path">{b.location}</code>{!b.reachable && <span className="admin-status-err-text"> {t("adminBackup.unreachable")}{b.reason ? `: ${b.reason}` : ""}</span>}</td>
                        <td>{t("adminStorage.fileCount", { count: b.files })} · {bytes(b.bytes)}</td>
                        <td>{b.restoreTo === "local" ? t("adminBackup.kind.local") : t("adminBackup.originalStorage")}</td>
                        <td>{b.write} / {b.same} / {b.conflict > 0 ? <span className="admin-status-err-text">{b.conflict}</span> : 0}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {plan.blocked ? (
              <p className="admin-status-err-text" role="alert">{t("adminBackup.blocked")}</p>
            ) : (
              <form className="admin-storage-form" onSubmit={(e) => void run(e)}>
                <FormField label={t("adminBackup.confirmLabel")} helpText={name}>
                  <Input autoComplete="off" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
                </FormField>
                <p className="admin-help-text">{t("adminBackup.pinNote")}</p>
                <div className="admin-status-actions">
                  <Button size="sm" type="button" onClick={onClose}>{t("adminBackup.close")}</Button>
                  <Button size="sm" variant="danger" type="submit" disabled={busy || confirm !== name} loading={busy}>{t("adminBackup.restoreThis")}</Button>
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
  const { t } = useTranslation();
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
      <Switch checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} label={t("adminBackup.scheduleOn")} />
      <FormField label={t("adminBackup.cron")} helpText={t("adminBackup.cronHelp")}>
        <Input value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} />
      </FormField>
      <FormField label={t("adminBackup.timezone")}><Input value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} /></FormField>
      <FormField label={t("adminBackup.keepLast")} helpText={t("adminBackup.keepLastHelp")}>
        <Input type="number" min={1} max={1000} value={form.keepLast} onChange={(e) => setForm({ ...form, keepLast: e.target.value })} />
      </FormField>
      <FormField label={t("adminBackup.maxAge")} helpText={t("adminBackup.maxAgeHelp")}>
        <Input type="number" min={1} max={3650} value={form.maxAgeDays} onChange={(e) => setForm({ ...form, maxAgeDays: e.target.value })} />
      </FormField>
      <Checkbox
        label={t("adminBackup.includeKey")}
        checked={form.includeSecretKey}
        onChange={(e) => setForm({ ...form, includeSecretKey: e.target.checked })}
      />
      <p className="admin-status-muted">{t("adminBackup.includeKeyHelp")}</p>
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}
      {saved && <p className="admin-status-ok-text" role="status">{t("adminBackup.saved")}</p>}
      <div className="admin-status-actions">
        <Button size="sm" variant="primary" type="submit" disabled={busy} loading={busy}>{t("adminBackup.saveSettings")}</Button>
      </div>
    </form>
  );
}

// ── 패널 ───────────────────────────────────────────────────────

export function AdminBackupPanel() {
  const { t } = useTranslation();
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
        setActionError(t("adminBackup.downloadNoPin"));
        return;
      }
      if (!res.ok) { setActionError(t("adminBackup.downloadFailed", { status: res.status })); return; }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      setActionError(t("adminStatus.serverError"));
    }
  };

  if (!o) {
    return (
      <>
        <PageHeader title={t("adminBackup.title")} />
        {error ? <p className="admin-status-err-text" role="alert">{error}</p> : <p className="admin-status-muted">{t("adminStorage.loading")}</p>}
      </>
    );
  }

  const last = o.lastAttempt;
  return (
    <>
      <PageHeader
        title={t("adminBackup.title")}
        actions={
          <Button size="sm" variant="primary" type="button" disabled={o.running !== null} loading={o.running?.kind === "backup"} onClick={() => void backupNow()}>
            {t("adminBackup.backupNow")}
          </Button>
        }
      />
      {actionError && <p className="admin-status-err-text" role="alert">{actionError}</p>}

      <div className="admin-status-grid">
        <section className="admin-status-card" aria-label={t("adminBackup.stateLabel")}>
          <p className="admin-status-card-title">{t("adminBackup.state")}</p>
          <dl className="admin-status-rows">
            <Row label={t("adminBackup.running")}>{o.running ? <Pill tone="info">{o.running.kind === "backup" ? t("adminBackup.kindBackup") : t("adminBackup.kindRestore")} · {o.running.step}</Pill> : <span className="admin-status-muted">{t("adminStatus.none")}</span>}</Row>
            <Row label={t("adminBackup.lastSuccess")}>{o.lastSuccess ? <>{when(o.lastSuccess.finishedAt)} · {bytes(o.lastSuccess.sizeBytes)}</> : <Pill tone="warn">{t("adminStatus.backup.none")}</Pill>}</Row>
            {last && last.status === "failed" && last.error && (
              <Row label={t("adminStatus.backup.lastFailure")}><span className="admin-status-err-text">{when(last.finishedAt)} · {last.error.message}</span><br /><span className="admin-status-muted">{last.error.hint}</span></Row>
            )}
            <Row label={t("adminBackup.nextRun")}>{o.settings.schedule.enabled ? when(o.nextRun) : <Pill tone="warn">{t("adminStatus.off")}</Pill>}</Row>
            <Row label={t("adminStatus.backup.folder")}><code className="admin-status-path">{o.dir}</code></Row>
            <Row label="secret.key">{o.settings.includeSecretKey ? <Pill tone="warn">{t("adminBackup.keyIncluded")}</Pill> : <>{t("adminBackup.keyExcluded", { source: o.keySource })}</>}</Row>
          </dl>
          <p className="admin-status-muted">{t("adminBackup.contentsNote")}</p>
        </section>

        <section className="admin-status-card" aria-label={t("adminBackup.scheduleTitle")}>
          <p className="admin-status-card-title">{t("adminBackup.scheduleTitle")}</p>
          <SettingsForm key={JSON.stringify(o.settings)} o={o} onSaved={setO} />
        </section>
      </div>

      <section className="admin-status-card admin-status-section" aria-label={t("adminBackup.listLabel")}>
        <p className="admin-status-card-title">{t("adminBackup.listTitle", { count: o.list.length })}</p>
        {o.list.length === 0 ? <p className="admin-status-muted">{t("adminBackup.listEmpty")}</p> : (
          <div className="admin-table-wrap admin-status-table-wrap">
            <table className="admin-table admin-status-table">
              <thead><tr><th>{t("adminBackup.colFile")}</th><th>{t("adminBackup.colCreated")}</th><th>{t("adminStorage.colSize")}</th><th>{t("adminBackup.colContents")}</th><th /></tr></thead>
              <tbody>
                {o.list.map((b) => (
                  <tr key={b.name}>
                    <td><code className="admin-status-path">{b.name}</code></td>
                    <td>{when(b.sidecar?.finishedAt ?? b.modifiedAt)}{b.sidecar && <span className="admin-status-muted"> · {triggerText(t, b.sidecar.trigger)}</span>}</td>
                    <td>{bytes(b.sizeBytes)}</td>
                    <td>
                      {b.sidecar
                        ? <>{b.sidecar.dbProvider} · {t("adminBackup.rows", { count: b.sidecar.tableRows })} · {t("adminStatus.backup.attachments", { count: b.sidecar.files })}{b.sidecar.missingFiles > 0 && <> <Pill tone="warn">{t("adminBackup.missingFiles", { count: b.sidecar.missingFiles })}</Pill></>}</>
                        : <Pill tone="warn">{t("adminBackup.noSidecar")}</Pill>}
                    </td>
                    <td>
                      <div className="admin-status-actions">
                        <Button size="sm" type="button" onClick={() => void download(b.name)}>{t("adminBackup.download")}</Button>
                        <Button size="sm" variant="ghost" type="button" disabled={o.running !== null} onClick={() => setRestoreName(b.name)}>{t("adminBackup.restoreButton")}</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="admin-status-card admin-status-section" aria-label={t("adminBackup.historyLabel")}>
        <p className="admin-status-card-title">{t("adminBackup.historyTitle")}</p>
        {o.history.length === 0 ? <p className="admin-status-muted">{t("adminBackup.historyEmpty")}</p> : (
          <ul className="admin-status-list">
            {o.history.map((h) => (
              <li key={h.id}>
                <Pill tone={h.status === "ok" ? "ok" : "err"}>{h.type === "backup" ? t("adminBackup.kindBackup") : t("adminBackup.kindRestore")} {h.status === "ok" ? t("adminBackup.success") : t("adminBackup.failure")}</Pill>{" "}
                {when(h.finishedAt)} · {triggerText(t, h.trigger)}
                {h.file && <> · <code className="admin-status-path">{h.file}</code></>}
                {h.sizeBytes !== null && <> · {bytes(h.sizeBytes)}</>}
                {h.error && <><br /><span className="admin-status-err-text">[{h.error.code}] {h.error.message}</span> <span className="admin-status-muted">{h.error.hint}</span></>}
                {h.pruned.length > 0 && <><br /><span className="admin-status-muted">{t("adminBackup.pruned", { list: h.pruned.join(", ") })}</span></>}
                {h.warnings.length > 0 && <><br /><span className="admin-status-muted">{t("adminBackup.warnings", { list: h.warnings.join(" / ") })}</span></>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {restoreName && <RestoreModal name={restoreName} onClose={() => { setRestoreName(null); void load(); }} />}
    </>
  );
}
