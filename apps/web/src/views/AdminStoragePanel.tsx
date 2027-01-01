import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { Button, Checkbox, FormField, Icon, Input, Modal, Select } from "@fieldstack/controls";

import i18n from "../i18n";
import { apiFetch } from "../lib/apiFetch";
import { bytes, Pill, Row, storageKindText, storageState, when, type StorageBackendInfo } from "./AdminStatusPanel";

/** "어디에서 → 어디로"의 화살표 */
function ArrowTo() {
  return <> <Icon name="arrow-right" size="sm" /> </>;
}

// ─── 저장소 관리 (단계 11) ──────────────────────────────────────────────────────
// 저장소 추가(NAS·S3)·시험·기본값·모듈/파일 종류별 덮어쓰기·옮기기 작업(미리보기 → 실행 → 원본 지우기).
// 서버는 S3 비밀 키를 돌려주지 않는다 — 키 ID 끝자리만 보인다. 입력한 키는 저장 뒤 화면에서 지운다.

interface Kind { module: string; kind: string; label: string; scope: string }
interface Rule { scope: string; backendId: string; updatedAt: string }
interface MoveItem { ref: string; key: string; module: string; kind: string; registered: boolean; sizeBytes: number | null; state: "move" | "target_has_copy" | "source_missing" }
interface MovePreview {
  total: number; toMove: number; targetHasCopy: number; sourceMissing: number; bytes: number;
  sample: MoveItem[]; unmanaged: number; problems: string[]; canRun: boolean;
}
interface MoveJob {
  id: string; from: string; to: string; module: string | null; kind: string | null;
  status: "running" | "done" | "failed" | "interrupted"; phase: string | null;
  total: number; done: number; bytes: number; error: string | null;
  result: { switched: unknown[]; skippedMissing: string[]; alreadyOnTarget: number; copied: number; cleanup?: { deleted: number; kept: number; errors: string[] } } | null;
  sourceCleanup: string | null; createdAt: string; finishedAt: string | null;
}
interface Overview { backends: StorageBackendInfo[]; rules: Rule[]; kinds: Kind[]; moves: MoveJob[]; moveRunning: boolean; keySource: string }
interface TestResult { ok: boolean; steps: { step: string; ok: boolean; detail?: string }[]; error: string | null; code: string | null }

const JOB_TONE: Record<MoveJob["status"], "ok" | "err" | "warn" | "info"> = { running: "info", done: "ok", failed: "err", interrupted: "warn" };
const PHASES = new Set(["plan", "copy", "verify", "switch", "done"]);
function phaseText(t: TFunction, phase: string | null): string | null {
  return phase && PHASES.has(phase) ? t(`adminStorage.phase.${phase}`) : phase;
}

async function callApi<T>(path: string, init: RequestInit = {}): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(path, { ...init, headers: { "Content-Type": "application/json" } });
    const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: unknown };
    if (!res.ok || !json.success) return { ok: false, error: typeof json.error === "string" ? json.error : i18n.t("adminStorage.requestFailed", { status: res.status }) };
    return { ok: true, data: json.data as T };
  } catch {
    return { ok: false, error: i18n.t("adminStatus.serverError") };
  }
}

function TestSteps({ test }: { test: TestResult }) {
  const { t } = useTranslation();
  return (
    <div className={test.ok ? "admin-status-ok-text" : "admin-status-err-text"} role={test.ok ? "status" : "alert"}>
      {test.ok ? t("adminStorage.testOk") : t("adminStorage.testFailed", { code: test.code ? ` [${test.code}]` : "", error: test.error ?? "" })}
      <span className="admin-status-muted"> — {test.steps.some((s) => s.ok)
        ? test.steps.filter((s) => s.ok).map((s, i) => <Fragment key={s.step}>{i > 0 && <ArrowTo />}{s.step}</Fragment>)
        : "—"}</span>
    </div>
  );
}

// ── 저장소 카드 ────────────────────────────────────────────────

function BackendCard({ b, onChanged }: { b: StorageBackendInfo; onChanged: (o: Overview) => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [form, setForm] = useState({ name: b.name, path: b.config.path ?? "", endpoint: b.config.endpoint ?? "", region: b.config.region ?? "", bucket: b.config.bucket ?? "", prefix: b.config.prefix ?? "", pathStyle: b.config.pathStyle !== false, accessKeyId: "", secretAccessKey: "" });
  const [confirmDelete, setConfirmDelete] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await fn(); } finally { setBusy(false); }
  };

  const doTest = () => run(async () => {
    const r = await callApi<{ test: TestResult } & Overview>(`/admin/storage/backends/${b.id}/test`, { method: "POST", body: JSON.stringify({ initialize: b.kind === "nas" }) });
    if (!r.ok) { setError(r.error); return; }
    setTest(r.data.test);
    onChanged(r.data);
  });

  const makeDefault = () => run(async () => {
    const r = await callApi<Overview>("/admin/storage/rules", { method: "PUT", body: JSON.stringify({ scope: "*", backendId: b.id }) });
    if (!r.ok) setError(r.error); else onChanged(r.data);
  });

  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const body: Record<string, unknown> = { name: form.name };
      if (b.kind === "nas") body["path"] = form.path;
      if (b.kind === "s3") {
        Object.assign(body, { endpoint: form.endpoint, region: form.region, bucket: form.bucket, prefix: form.prefix, pathStyle: form.pathStyle });
        if (form.accessKeyId || form.secretAccessKey) Object.assign(body, { accessKeyId: form.accessKeyId, secretAccessKey: form.secretAccessKey });
      }
      const r = await callApi<Overview>(`/admin/storage/backends/${b.id}`, { method: "PATCH", body: JSON.stringify(body) });
      setForm((f) => ({ ...f, accessKeyId: "", secretAccessKey: "" }));
      if (!r.ok) { setError(r.error); return; }
      setEditOpen(false);
      onChanged(r.data);
    });
  };

  const remove = () => run(async () => {
    const r = await callApi<Overview>(`/admin/storage/backends/${b.id}`, { method: "DELETE" });
    setConfirmDelete(false);
    if (!r.ok) setError(r.error); else onChanged(r.data);
  });

  const [stateText, stateTone] = storageState(t, b.state);
  return (
    <li className="admin-status-card admin-status-integration">
      <div className="admin-status-card-head">
        <div>
          <p className="admin-status-card-title">{b.name} {b.isDefault && <Pill tone="info">{t("adminStorage.default")}</Pill>}</p>
          <p className="admin-status-muted">{storageKindText(t, b.kind)}{b.builtin ? ` · ${t("adminStorage.builtin")}` : ""}</p>
        </div>
        <Pill tone={stateTone}>{stateText}</Pill>
      </div>
      <dl className="admin-status-rows">
        <Row label={t("adminStorage.location")}><code className="admin-status-path">{b.location}</code></Row>
        {b.kind === "s3" && b.config.region && <Row label={t("adminStorage.regionStyle")}>{b.config.region} · {b.config.pathStyle !== false ? t("adminStorage.pathStyle") : t("adminStorage.virtualHost")}</Row>}
        {b.credentials && (
          <Row label={t("adminStorage.accessKey")}>
            {b.credentials.set ? <><code>{b.credentials.hint ?? "••••"}</code>{!b.credentials.readable && <span className="admin-status-err-text"> {t("adminStorage.keyUnreadable")}</span>}</> : <span className="admin-status-err-text">{t("adminStatus.none")}</span>}
          </Row>
        )}
        <Row label={t("adminStorage.files")}>{t("adminStorage.fileCount", { count: b.files })}{b.bytes > 0 ? ` · ${bytes(b.bytes)}` : ""}</Row>
        <Row label={t("adminStorage.rulesUsing")}>{b.scopes.length > 0 ? b.scopes.map((s) => (s === "*" ? t("adminStorage.default") : s)).join(", ") : <span className="admin-status-muted">{t("adminStatus.none")}</span>}</Row>
        <Row label={t("adminStorage.lastChecked")}>{when(b.lastCheckedAt)}{b.lastOkAt ? <span className="admin-status-muted"> · {t("adminStatus.storage.lastOk", { at: when(b.lastOkAt) })}</span> : null}</Row>
        {b.state === "error" && b.lastError && <Row label={t("adminStorage.reason")}><span className="admin-status-err-text">{b.lastError}</span></Row>}
      </dl>
      <div className="admin-status-actions">
        <Button size="sm" type="button" disabled={busy} loading={busy} onClick={() => void doTest()}>{t("adminStorage.test")}</Button>
        {!b.isDefault && <Button size="sm" type="button" disabled={busy} onClick={() => void makeDefault()}>{t("adminStorage.makeDefault")}</Button>}
        {!b.builtin && <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => setEditOpen(true)}>{t("adminStorage.edit")}</Button>}
        {!b.builtin && <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => setConfirmDelete(true)}>{t("adminStorage.delete")}</Button>}
      </div>
      {test && <TestSteps test={test} />}
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}

      <Modal open={editOpen} onClose={() => { setEditOpen(false); setForm((f) => ({ ...f, accessKeyId: "", secretAccessKey: "" })); }} title={t("adminStorage.editTitle", { name: b.name })} size="sm">
        <form onSubmit={save} className="admin-storage-form">
          <FormField label={t("adminStorage.name")}><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></FormField>
          {b.kind === "nas" && (
            <FormField label={t("adminStorage.mountPath")} helpText={t("adminStorage.mountPathEditHelp")}>
              <Input value={form.path} onChange={(e) => setForm({ ...form, path: e.target.value })} />
            </FormField>
          )}
          {b.kind === "s3" && (
            <>
              <FormField label={t("adminStorage.endpoint")}><Input value={form.endpoint} onChange={(e) => setForm({ ...form, endpoint: e.target.value })} /></FormField>
              <FormField label={t("adminStorage.bucket")}><Input value={form.bucket} onChange={(e) => setForm({ ...form, bucket: e.target.value })} /></FormField>
              <FormField label={t("adminStorage.region")}><Input value={form.region} onChange={(e) => setForm({ ...form, region: e.target.value })} /></FormField>
              <FormField label={t("adminStorage.prefix")}><Input value={form.prefix} onChange={(e) => setForm({ ...form, prefix: e.target.value })} /></FormField>
              <Checkbox label={t("adminStorage.pathStyleShort")} checked={form.pathStyle} onChange={(e) => setForm({ ...form, pathStyle: e.target.checked })} />
              <FormField label={t("adminStorage.newAccessKeyId")}><Input autoComplete="off" value={form.accessKeyId} onChange={(e) => setForm({ ...form, accessKeyId: e.target.value })} /></FormField>
              <FormField label={t("adminStorage.newSecretKey")} helpText={t("adminStorage.newSecretKeyHelp")}><Input type="password" autoComplete="off" value={form.secretAccessKey} onChange={(e) => setForm({ ...form, secretAccessKey: e.target.value })} /></FormField>
            </>
          )}
          <div className="admin-modal-actions">
            <Button size="sm" type="button" onClick={() => setEditOpen(false)}>{t("adminStatus.cancel")}</Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy} loading={busy}>{t("adminStatus.save")}</Button>
          </div>
        </form>
      </Modal>
      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title={t("adminStorage.deleteTitle", { name: b.name })} size="sm">
        <p>{t("adminStorage.deleteBody")}</p>
        <div className="admin-modal-actions">
          <Button size="sm" type="button" onClick={() => setConfirmDelete(false)}>{t("adminStatus.cancel")}</Button>
          <Button size="sm" variant="danger" type="button" onClick={() => void remove()} disabled={busy}>{t("adminStorage.delete")}</Button>
        </div>
      </Modal>
    </li>
  );
}

// ── 저장소 추가 ────────────────────────────────────────────────

function AddBackend({ onAdded }: { onAdded: (o: Overview, test: TestResult) => void }) {
  const { t } = useTranslation();
  const empty = { kind: "nas" as "nas" | "s3", name: "", path: "", endpoint: "", region: "us-east-1", bucket: "", prefix: "", pathStyle: true, accessKeyId: "", secretAccessKey: "" };
  const [f, setF] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body = f.kind === "nas"
      ? { kind: "nas", name: f.name, path: f.path }
      : { kind: "s3", name: f.name, endpoint: f.endpoint, region: f.region, bucket: f.bucket, prefix: f.prefix, pathStyle: f.pathStyle, accessKeyId: f.accessKeyId, secretAccessKey: f.secretAccessKey };
    const r = await callApi<{ test: TestResult } & Overview>("/admin/storage/backends", { method: "POST", body: JSON.stringify(body) });
    setBusy(false);
    // 비밀 키는 성공·실패와 관계없이 바로 지운다
    setF((x) => ({ ...x, accessKeyId: "", secretAccessKey: "" }));
    if (!r.ok) { setError(r.error); return; }
    setF(empty);
    onAdded(r.data, r.data.test);
  };

  return (
    <form className="admin-status-card admin-storage-form" onSubmit={(e) => void submit(e)} aria-label={t("adminStorage.addTitle")}>
      <p className="admin-status-card-title">{t("adminStorage.addTitle")}</p>
      <FormField label={t("adminStorage.kind")}>
        <Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value === "s3" ? "s3" : "nas" })}
          options={[{ value: "nas", label: t("adminStorage.kindNas") }, { value: "s3", label: t("adminStorage.kindS3") }]} />
      </FormField>
      <FormField label={t("adminStorage.name")}><Input value={f.name} placeholder={f.kind === "nas" ? t("adminStorage.namePlaceholderNas") : t("adminStorage.namePlaceholderS3")} onChange={(e) => setF({ ...f, name: e.target.value })} /></FormField>
      {f.kind === "nas" ? (
        <FormField label={t("adminStorage.mountPath")} helpText={t("adminStorage.mountPathHelp")}>
          <Input value={f.path} placeholder={t("adminStorage.mountPathPlaceholder")} onChange={(e) => setF({ ...f, path: e.target.value })} />
        </FormField>
      ) : (
        <>
          <FormField label={t("adminStorage.endpoint")} helpText={t("adminStorage.endpointHelp")}><Input value={f.endpoint} placeholder="https://s3.example.com" onChange={(e) => setF({ ...f, endpoint: e.target.value })} /></FormField>
          <FormField label={t("adminStorage.bucket")}><Input value={f.bucket} onChange={(e) => setF({ ...f, bucket: e.target.value })} /></FormField>
          <FormField label={t("adminStorage.regionLong")}><Input value={f.region} onChange={(e) => setF({ ...f, region: e.target.value })} /></FormField>
          <FormField label={t("adminStorage.prefix")}><Input value={f.prefix} placeholder="fieldstack/" onChange={(e) => setF({ ...f, prefix: e.target.value })} /></FormField>
          <Checkbox label={t("adminStorage.pathStyleLong")} checked={f.pathStyle} onChange={(e) => setF({ ...f, pathStyle: e.target.checked })} />
          <FormField label={t("adminStorage.accessKeyId")}><Input autoComplete="off" value={f.accessKeyId} onChange={(e) => setF({ ...f, accessKeyId: e.target.value })} /></FormField>
          <FormField label={t("adminStorage.secretKey")} helpText={t("adminStorage.secretKeyHelp")}><Input type="password" autoComplete="off" value={f.secretAccessKey} onChange={(e) => setF({ ...f, secretAccessKey: e.target.value })} /></FormField>
        </>
      )}
      <div className="admin-status-actions">
        <Button size="sm" variant="primary" type="submit" disabled={busy || !f.name.trim()} loading={busy}>{t("adminStorage.addAndTest")}</Button>
      </div>
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}
    </form>
  );
}

// ── 패널 ──────────────────────────────────────────────────────

export function AdminStoragePanel() {
  const { t } = useTranslation();
  const [o, setO] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<TestResult | null>(null);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [move, setMove] = useState({ from: "local", to: "", scope: "" });
  const [preview, setPreview] = useState<MovePreview | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [moveBusy, setMoveBusy] = useState(false);
  const [watching, setWatching] = useState<string | null>(null);
  const [cleanup, setCleanup] = useState<{ job: MoveJob; deletable: number; kept: number; errors: string[] } | null>(null);
  const timer = useRef<number | null>(null);

  const load = useCallback(async () => {
    const r = await callApi<Overview>("/admin/storage");
    if (!r.ok) { setError(r.error); return; }
    setError(null);
    setO(r.data);
  }, []);

  useEffect(() => { void load(); }, [load]);

  // 진행 중인 작업 따라가기
  useEffect(() => {
    if (!watching) return;
    const tick = async () => {
      const r = await callApi<{ job: MoveJob; running: boolean }>(`/admin/storage/moves/${watching}`);
      if (r.ok && r.data.job.status !== "running") {
        setWatching(null);
        void load();
        return;
      }
      if (r.ok) setO((prev) => (prev ? { ...prev, moves: [r.data.job, ...prev.moves.filter((m) => m.id !== r.data.job.id)] } : prev));
      timer.current = window.setTimeout(() => void tick(), 1000);
    };
    void tick();
    return () => { if (timer.current) window.clearTimeout(timer.current); };
  }, [watching, load]);

  if (!o) {
    return (
      <>
        <div className="admin-content-header"><h1 className="admin-content-title">{t("adminStorage.title")}</h1></div>
        {error ? <p className="admin-status-err-text" role="alert">{error}</p> : <p className="admin-status-muted">{t("adminStorage.loading")}</p>}
      </>
    );
  }

  const name = (id: string) => o.backends.find((b) => b.id === id)?.name ?? id;
  const backendOptions = o.backends.map((b) => ({ value: b.id, label: `${b.name} (${storageKindText(t, b.kind)})` }));
  const defaultId = o.rules.find((r) => r.scope === "*")?.backendId ?? "local";
  const modules = [...new Set(o.kinds.map((k) => k.module))];
  const ruleFor = (scope: string) => o.rules.find((r) => r.scope === scope)?.backendId ?? "";

  const setRule = async (scope: string, backendId: string | null) => {
    setRuleError(null);
    const r = await callApi<Overview>("/admin/storage/rules", { method: "PUT", body: JSON.stringify({ scope, backendId }) });
    if (!r.ok) setRuleError(r.error); else setO(r.data);
  };

  const scopeBody = () => {
    const [module, kind] = move.scope ? move.scope.split(":") : [];
    return { from: move.from, to: move.to, module: module ?? null, kind: kind ?? null };
  };

  const doPreview = async () => {
    setMoveBusy(true);
    setMoveError(null);
    setPreview(null);
    const r = await callApi<MovePreview>("/admin/storage/moves/preview", { method: "POST", body: JSON.stringify(scopeBody()) });
    setMoveBusy(false);
    if (!r.ok) setMoveError(r.error); else setPreview(r.data);
  };

  const doStart = async () => {
    setMoveBusy(true);
    setMoveError(null);
    const r = await callApi<{ id: string; job: MoveJob }>("/admin/storage/moves", { method: "POST", body: JSON.stringify(scopeBody()) });
    setMoveBusy(false);
    if (!r.ok) { setMoveError(r.error); return; }
    setPreview(null);
    setWatching(r.data.id);
  };

  const askCleanup = async (job: MoveJob) => {
    const r = await callApi<{ deletable: number; kept: number; errors: string[] }>(`/admin/storage/moves/${job.id}/cleanup`, { method: "POST", body: JSON.stringify({ dryRun: true }) });
    if (!r.ok) { setMoveError(r.error); return; }
    setCleanup({ job, ...r.data });
  };

  const doCleanup = async () => {
    if (!cleanup) return;
    const r = await callApi<{ deleted: number }>(`/admin/storage/moves/${cleanup.job.id}/cleanup`, { method: "POST", body: JSON.stringify({ dryRun: false }) });
    setCleanup(null);
    if (!r.ok) setMoveError(r.error);
    void load();
  };

  return (
    <>
      <div className="admin-content-header">
        <div>
          <p className="admin-kicker">{t("adminStatus.storage.title")}</p>
          <h1 className="admin-content-title">{t("adminStorage.title")}</h1>
        </div>
        <Button size="sm" type="button" onClick={() => void load()}>{t("adminStorage.reload")}</Button>
      </div>
      <p className="admin-status-muted">
        {t("adminStorage.intro")}{" "}
        {t("adminStorage.keyEncryption", { source: o.keySource === "env" ? t("adminStatus.int.keyEnv") : o.keySource === "file" ? t("adminStatus.int.keyFile") : t("adminStatus.int.keyNoneSaved") })}
      </p>
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}
      {notice && <TestSteps test={notice} />}

      <section aria-label={t("adminStorage.listLabel")} className="admin-status-section">
        <ul className="admin-status-integrations">
          {o.backends.map((b) => <BackendCard key={`${b.id}-${b.lastCheckedAt ?? ""}-${b.name}`} b={b} onChanged={setO} />)}
        </ul>
      </section>

      <div className="admin-status-grid">
        <AddBackend onAdded={(data, test) => { setO(data); setNotice(test); }} />

        <section className="admin-status-card admin-storage-form" aria-label={t("adminStorage.rulesTitle")}>
          <p className="admin-status-card-title">{t("adminStorage.rulesTitle")}</p>
          <p className="admin-status-muted">{t("adminStorage.rulesHelp")}</p>
          <FormField label={t("adminStorage.defaultBackend")}>
            <Select value={defaultId} options={backendOptions} onChange={(e) => void setRule("*", e.target.value)} />
          </FormField>
          {modules.map((m) => (
            <div key={m} className="admin-storage-rule-group">
              <FormField label={t("adminStorage.moduleAll", { module: m })}>
                <Select value={ruleFor(m)} options={[{ value: "", label: t("adminStorage.followDefault") }, ...backendOptions]} onChange={(e) => void setRule(m, e.target.value || null)} />
              </FormField>
              {o.kinds.filter((k) => k.module === m).map((k) => (
                <FormField key={k.scope} label={`${k.label} (${k.scope})`}>
                  <Select value={ruleFor(k.scope)} options={[{ value: "", label: t("adminStorage.followModule") }, ...backendOptions]} onChange={(e) => void setRule(k.scope, e.target.value || null)} />
                </FormField>
              ))}
            </div>
          ))}
          {ruleError && <p className="admin-status-err-text" role="alert">{ruleError}</p>}
        </section>
      </div>

      <section className="admin-status-card admin-storage-form" aria-label={t("adminStorage.moveTitle")}>
        <p className="admin-status-card-title">{t("adminStorage.moveTitle")}</p>
        <p className="admin-status-muted">{t("adminStorage.moveHelp")}</p>
        <div className="admin-storage-move-row">
          <FormField label={t("adminStorage.moveFrom")}><Select value={move.from} options={backendOptions} onChange={(e) => { setMove({ ...move, from: e.target.value }); setPreview(null); }} /></FormField>
          <FormField label={t("adminStorage.moveTo")}><Select value={move.to} placeholder={t("adminStorage.choose")} options={backendOptions.filter((b) => b.value !== move.from)} onChange={(e) => { setMove({ ...move, to: e.target.value }); setPreview(null); }} /></FormField>
          <FormField label={t("adminStorage.scope")}>
            <Select value={move.scope} onChange={(e) => { setMove({ ...move, scope: e.target.value }); setPreview(null); }}
              options={[{ value: "", label: t("adminStorage.allFiles") }, ...modules.map((m) => ({ value: m, label: t("adminStorage.moduleScope", { module: m }) })), ...o.kinds.map((k) => ({ value: k.scope, label: k.label }))]} />
          </FormField>
        </div>
        <div className="admin-status-actions">
          <Button size="sm" type="button" disabled={moveBusy || !move.to || Boolean(watching)} onClick={() => void doPreview()}>{t("adminStorage.preview")}</Button>
          <Button size="sm" variant="primary" type="button" disabled={moveBusy || !preview?.canRun || Boolean(watching)} onClick={() => void doStart()}>{t("adminStorage.startMove")}</Button>
        </div>
        {moveError && <p className="admin-status-err-text" role="alert">{moveError}</p>}
        {preview && (
          <div className="admin-storage-preview" aria-label={t("adminStorage.previewLabel")}>
            <p>
              <strong>{name(move.from)}<ArrowTo />{name(move.to)}</strong>: {t("adminStorage.previewSummary", { count: preview.total, size: bytes(preview.bytes), toMove: preview.toMove, targetHasCopy: preview.targetHasCopy, sourceMissing: preview.sourceMissing })}
            </p>
            {preview.problems.map((p) => <p key={p} className="admin-status-err-text">{p}</p>)}
            {!preview.canRun && preview.total === 0 && <p className="admin-status-muted">{t("adminStorage.nothingToMove")}</p>}
            {preview.sample.length > 0 && (
              <div className="admin-table-wrap admin-status-table-wrap">
                <table className="admin-table admin-status-table">
                  <thead><tr><th>{t("adminStorage.colKey")}</th><th>{t("adminStorage.colKind")}</th><th>{t("adminStorage.colSize")}</th><th>{t("adminStorage.colAction")}</th></tr></thead>
                  <tbody>
                    {preview.sample.map((it) => (
                      <tr key={it.ref}><td><code className="admin-status-path">{it.key}</code>{!it.registered && <span className="admin-status-muted"> {t("adminStorage.legacyKey")}</span>}</td><td>{it.module}:{it.kind}</td><td>{bytes(it.sizeBytes)}</td><td>{t(`adminStorage.itemState.${it.state}`)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        <p className="admin-status-card-title">{t("adminStorage.recentMoves")}</p>
        {o.moves.length === 0 ? <p className="admin-status-muted">{t("adminStorage.noMoves")}</p> : (
          <ul className="admin-status-list admin-storage-jobs">
            {o.moves.map((j) => {
              const text = t(`adminStorage.jobStatus.${j.status}`);
              const tone = JOB_TONE[j.status];
              return (
                <li key={j.id}>
                  <Pill tone={tone}>{text}</Pill> {name(j.from)}<ArrowTo />{name(j.to)}{j.module ? ` · ${j.kind ? `${j.module}:${j.kind}` : j.module}` : ""}
                  <span className="admin-status-muted"> · {when(j.createdAt)}</span>
                  {j.status === "running" && <span> · {phaseText(t, j.phase)} {j.done}/{j.total}</span>}
                  {j.result && j.status === "done" && (
                    <span className="admin-status-muted"> · {t("adminStorage.jobResult", { switched: j.result.switched.length, copied: j.result.copied, already: j.result.alreadyOnTarget, missing: j.result.skippedMissing.length })}
                      {j.sourceCleanup === "kept" || j.sourceCleanup === "deleted" || j.sourceCleanup === "partial" ? ` · ${t(`adminStorage.cleanup.${j.sourceCleanup}`)}` : ""}</span>
                  )}
                  {j.error && <div className={j.status === "done" ? "admin-status-muted" : "admin-status-err-text"}>{j.error}</div>}
                  {j.status === "done" && j.sourceCleanup === "kept" && (
                    <div><Button size="sm" variant="ghost" type="button" onClick={() => void askCleanup(j)}>{t("adminStorage.cleanupButton")}</Button></div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <Modal open={cleanup !== null} onClose={() => setCleanup(null)} title={t("adminStorage.cleanupTitle")} size="sm">
        {cleanup && (
          <>
            <p>
              {t("adminStorage.cleanupBody", { from: name(cleanup.job.from), count: cleanup.deletable, to: name(cleanup.job.to) })}
              {cleanup.kept > 0 && ` ${t("adminStorage.cleanupKept", { count: cleanup.kept })}`}
            </p>
            {cleanup.errors.slice(0, 5).map((e) => <p key={e} className="admin-status-err-text">{e}</p>)}
            <div className="admin-modal-actions">
              <Button size="sm" type="button" onClick={() => setCleanup(null)}>{t("adminStatus.cancel")}</Button>
              <Button size="sm" variant="danger" type="button" disabled={cleanup.deletable === 0} onClick={() => void doCleanup()}>{t("adminStorage.delete")}</Button>
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
