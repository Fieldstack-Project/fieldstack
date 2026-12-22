import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { Button, Checkbox, FormField, Input, Modal, Select } from "@fieldstack/controls";

import { apiFetch } from "../lib/apiFetch";
import { bytes, Pill, Row, STORAGE_KIND_TEXT, STORAGE_STATE, when, type StorageBackendInfo } from "./AdminStatusPanel";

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

const JOB_STATUS: Record<MoveJob["status"], [string, "ok" | "err" | "warn" | "info"]> = {
  running: ["진행 중", "info"],
  done: ["끝남", "ok"],
  failed: ["실패 (전환 전)", "err"],
  interrupted: ["중단됨", "warn"],
};
const PHASE_TEXT: Record<string, string> = { plan: "준비", copy: "복사", verify: "검증", switch: "전환", done: "끝" };
const ITEM_STATE: Record<MoveItem["state"], string> = { move: "옮김", target_has_copy: "받을 곳에 이미 있음", source_missing: "원본 없음 — 건너뜀" };

async function callApi<T>(path: string, init: RequestInit = {}): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const res = await apiFetch(path, { ...init, headers: { "Content-Type": "application/json" } });
    const json = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: unknown };
    if (!res.ok || !json.success) return { ok: false, error: typeof json.error === "string" ? json.error : `요청 실패 (HTTP ${res.status})` };
    return { ok: true, data: json.data as T };
  } catch {
    return { ok: false, error: "서버에 연결하지 못했습니다." };
  }
}

function TestSteps({ test }: { test: TestResult }) {
  return (
    <div className={test.ok ? "admin-status-ok-text" : "admin-status-err-text"} role={test.ok ? "status" : "alert"}>
      {test.ok ? "시험 통과" : `시험 실패${test.code ? ` [${test.code}]` : ""}: ${test.error ?? ""}`}
      <span className="admin-status-muted"> — {test.steps.filter((s) => s.ok).map((s) => s.step).join(" → ") || "—"}</span>
    </div>
  );
}

// ── 저장소 카드 ────────────────────────────────────────────────

function BackendCard({ b, onChanged }: { b: StorageBackendInfo; onChanged: (o: Overview) => void }) {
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

  const [stateText, stateTone] = STORAGE_STATE[b.state];
  return (
    <li className="admin-status-card admin-status-integration">
      <div className="admin-status-card-head">
        <div>
          <p className="admin-status-card-title">{b.name} {b.isDefault && <Pill tone="info">기본</Pill>}</p>
          <p className="admin-status-muted">{STORAGE_KIND_TEXT[b.kind]}{b.builtin ? " · 기본으로 있는 저장소 (지울 수 없음)" : ""}</p>
        </div>
        <Pill tone={stateTone}>{stateText}</Pill>
      </div>
      <dl className="admin-status-rows">
        <Row label="위치"><code className="admin-status-path">{b.location}</code></Row>
        {b.kind === "s3" && b.config.region && <Row label="지역·방식">{b.config.region} · {b.config.pathStyle !== false ? "경로 스타일" : "가상 호스트 스타일"}</Row>}
        {b.credentials && (
          <Row label="접근 키">
            {b.credentials.set ? <><code>{b.credentials.hint ?? "••••"}</code>{!b.credentials.readable && <span className="admin-status-err-text"> 읽지 못함 — 다시 넣어 주세요</span>}</> : <span className="admin-status-err-text">없음</span>}
          </Row>
        )}
        <Row label="파일">{b.files}개{b.bytes > 0 ? ` · ${bytes(b.bytes)}` : ""}</Row>
        <Row label="쓰는 규칙">{b.scopes.length > 0 ? b.scopes.map((s) => (s === "*" ? "기본" : s)).join(", ") : <span className="admin-status-muted">없음</span>}</Row>
        <Row label="마지막 확인">{when(b.lastCheckedAt)}{b.lastOkAt ? <span className="admin-status-muted"> · 마지막 정상 {when(b.lastOkAt)}</span> : null}</Row>
        {b.state === "error" && b.lastError && <Row label="이유"><span className="admin-status-err-text">{b.lastError}</span></Row>}
      </dl>
      <div className="admin-status-actions">
        <Button size="sm" type="button" disabled={busy} loading={busy} onClick={() => void doTest()}>시험</Button>
        {!b.isDefault && <Button size="sm" type="button" disabled={busy} onClick={() => void makeDefault()}>기본으로</Button>}
        {!b.builtin && <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => setEditOpen(true)}>수정</Button>}
        {!b.builtin && <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => setConfirmDelete(true)}>지우기</Button>}
      </div>
      {test && <TestSteps test={test} />}
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}

      <Modal open={editOpen} onClose={() => { setEditOpen(false); setForm((f) => ({ ...f, accessKeyId: "", secretAccessKey: "" })); }} title={`${b.name} 수정`} size="sm">
        <form onSubmit={save} className="admin-storage-form">
          <FormField label="이름"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></FormField>
          {b.kind === "nas" && (
            <FormField label="마운트한 폴더 (절대 경로)" helpText="경로를 바꾸면 이 저장소의 파일이 새 경로에 그대로 있어야 합니다.">
              <Input value={form.path} onChange={(e) => setForm({ ...form, path: e.target.value })} />
            </FormField>
          )}
          {b.kind === "s3" && (
            <>
              <FormField label="엔드포인트"><Input value={form.endpoint} onChange={(e) => setForm({ ...form, endpoint: e.target.value })} /></FormField>
              <FormField label="버킷"><Input value={form.bucket} onChange={(e) => setForm({ ...form, bucket: e.target.value })} /></FormField>
              <FormField label="지역"><Input value={form.region} onChange={(e) => setForm({ ...form, region: e.target.value })} /></FormField>
              <FormField label="버킷 안 경로 (선택)"><Input value={form.prefix} onChange={(e) => setForm({ ...form, prefix: e.target.value })} /></FormField>
              <Checkbox label="경로 스타일 (MinIO 등)" checked={form.pathStyle} onChange={(e) => setForm({ ...form, pathStyle: e.target.checked })} />
              <FormField label="새 접근 키 ID (바꿀 때만)"><Input autoComplete="off" value={form.accessKeyId} onChange={(e) => setForm({ ...form, accessKeyId: e.target.value })} /></FormField>
              <FormField label="새 비밀 키 (바꿀 때만)" helpText="저장한 키는 다시 보여 주지 않습니다."><Input type="password" autoComplete="off" value={form.secretAccessKey} onChange={(e) => setForm({ ...form, secretAccessKey: e.target.value })} /></FormField>
            </>
          )}
          <div className="admin-modal-actions">
            <Button size="sm" type="button" onClick={() => setEditOpen(false)}>취소</Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy} loading={busy}>저장</Button>
          </div>
        </form>
      </Modal>
      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title={`${b.name} 지우기`} size="sm">
        <p>저장소 설정만 지웁니다 (폴더·버킷의 파일은 그대로). 이 저장소에 기록된 파일이나 규칙이 있으면 지우지 않습니다.</p>
        <div className="admin-modal-actions">
          <Button size="sm" type="button" onClick={() => setConfirmDelete(false)}>취소</Button>
          <Button size="sm" variant="danger" type="button" onClick={() => void remove()} disabled={busy}>지우기</Button>
        </div>
      </Modal>
    </li>
  );
}

// ── 저장소 추가 ────────────────────────────────────────────────

function AddBackend({ onAdded }: { onAdded: (o: Overview, test: TestResult) => void }) {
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
    <form className="admin-status-card admin-storage-form" onSubmit={(e) => void submit(e)} aria-label="저장소 추가">
      <p className="admin-status-card-title">저장소 추가</p>
      <FormField label="종류">
        <Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value === "s3" ? "s3" : "nas" })}
          options={[{ value: "nas", label: "NAS (OS에서 마운트한 폴더 — SMB·NFS)" }, { value: "s3", label: "S3 호환 (MinIO·R2·B2 등)" }]} />
      </FormField>
      <FormField label="이름"><Input value={f.name} placeholder={f.kind === "nas" ? "예: 집 NAS" : "예: 백업 버킷"} onChange={(e) => setF({ ...f, name: e.target.value })} /></FormField>
      {f.kind === "nas" ? (
        <FormField label="마운트한 폴더 (절대 경로)" helpText="SMB·NFS 마운트는 OS에서 먼저 하세요. Fieldstack은 폴더를 만들지 않고, 처음 연결할 때 표시 파일(.fieldstack-storage.json)을 남겨서 마운트가 풀린 빈 폴더에는 쓰지 않습니다.">
          <Input value={f.path} placeholder="/mnt/nas/fieldstack 또는 Z:\fieldstack" onChange={(e) => setF({ ...f, path: e.target.value })} />
        </FormField>
      ) : (
        <>
          <FormField label="엔드포인트" helpText="http(s) 주소만. 주소 안에 키를 넣지 마세요."><Input value={f.endpoint} placeholder="https://s3.example.com" onChange={(e) => setF({ ...f, endpoint: e.target.value })} /></FormField>
          <FormField label="버킷"><Input value={f.bucket} onChange={(e) => setF({ ...f, bucket: e.target.value })} /></FormField>
          <FormField label="지역 (region)"><Input value={f.region} onChange={(e) => setF({ ...f, region: e.target.value })} /></FormField>
          <FormField label="버킷 안 경로 (선택)"><Input value={f.prefix} placeholder="fieldstack/" onChange={(e) => setF({ ...f, prefix: e.target.value })} /></FormField>
          <Checkbox label="경로 스타일 (엔드포인트/버킷/키 — MinIO 등)" checked={f.pathStyle} onChange={(e) => setF({ ...f, pathStyle: e.target.checked })} />
          <FormField label="접근 키 ID"><Input autoComplete="off" value={f.accessKeyId} onChange={(e) => setF({ ...f, accessKeyId: e.target.value })} /></FormField>
          <FormField label="비밀 키" helpText="암호화해 저장하고 다시 보여 주지 않습니다 (키 ID 끝자리만)."><Input type="password" autoComplete="off" value={f.secretAccessKey} onChange={(e) => setF({ ...f, secretAccessKey: e.target.value })} /></FormField>
        </>
      )}
      <div className="admin-status-actions">
        <Button size="sm" variant="primary" type="submit" disabled={busy || !f.name.trim()} loading={busy}>추가하고 시험</Button>
      </div>
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}
    </form>
  );
}

// ── 패널 ──────────────────────────────────────────────────────

export function AdminStoragePanel() {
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
        <div className="admin-content-header"><h1 className="admin-content-title">저장소</h1></div>
        {error ? <p className="admin-status-err-text" role="alert">{error}</p> : <p className="admin-status-muted">불러오는 중…</p>}
      </>
    );
  }

  const name = (id: string) => o.backends.find((b) => b.id === id)?.name ?? id;
  const backendOptions = o.backends.map((b) => ({ value: b.id, label: `${b.name} (${STORAGE_KIND_TEXT[b.kind]})` }));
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
          <p className="admin-kicker">파일 저장소</p>
          <h1 className="admin-content-title">저장소</h1>
        </div>
        <Button size="sm" type="button" onClick={() => void load()}>다시 불러오기</Button>
      </div>
      <p className="admin-status-muted">
        영수증 같은 첨부파일을 어디에 둘지 정합니다. 파일마다 저장한 저장소를 기억하므로 기본값을 바꿔도 옛 파일은 원래 저장소에서 열립니다.
        저장소에 연결하지 못하면 그 저장소를 쓰는 작업만 실패하고 다시 시도할 수 있습니다. 이미 있는 파일을 옮기려면 아래 "파일 옮기기"를 쓰세요.
        S3 키 암호화: {o.keySource === "env" ? "환경변수 FIELDSTACK_SECRET_KEY" : o.keySource === "file" ? "데이터 폴더 secret.key (백업에 꼭 포함)" : "아직 저장한 키 없음"}.
      </p>
      {error && <p className="admin-status-err-text" role="alert">{error}</p>}
      {notice && <TestSteps test={notice} />}

      <section aria-label="저장소 목록" className="admin-status-section">
        <ul className="admin-status-integrations">
          {o.backends.map((b) => <BackendCard key={`${b.id}-${b.lastCheckedAt ?? ""}-${b.name}`} b={b} onChanged={setO} />)}
        </ul>
      </section>

      <div className="admin-status-grid">
        <AddBackend onAdded={(data, test) => { setO(data); setNotice(test); }} />

        <section className="admin-status-card admin-storage-form" aria-label="어디에 저장할지">
          <p className="admin-status-card-title">어디에 저장할지</p>
          <p className="admin-status-muted">새 파일에만 적용됩니다. 가장 좁은 규칙이 이깁니다 (파일 종류 → 모듈 → 기본).</p>
          <FormField label="기본 저장소">
            <Select value={defaultId} options={backendOptions} onChange={(e) => void setRule("*", e.target.value)} />
          </FormField>
          {modules.map((m) => (
            <div key={m} className="admin-storage-rule-group">
              <FormField label={`모듈 ${m} 전체`}>
                <Select value={ruleFor(m)} options={[{ value: "", label: "(기본 따름)" }, ...backendOptions]} onChange={(e) => void setRule(m, e.target.value || null)} />
              </FormField>
              {o.kinds.filter((k) => k.module === m).map((k) => (
                <FormField key={k.scope} label={`${k.label} (${k.scope})`}>
                  <Select value={ruleFor(k.scope)} options={[{ value: "", label: "(모듈·기본 따름)" }, ...backendOptions]} onChange={(e) => void setRule(k.scope, e.target.value || null)} />
                </FormField>
              ))}
            </div>
          ))}
          {ruleError && <p className="admin-status-err-text" role="alert">{ruleError}</p>}
        </section>
      </div>

      <section className="admin-status-card admin-storage-form" aria-label="파일 옮기기">
        <p className="admin-status-card-title">파일 옮기기</p>
        <p className="admin-status-muted">
          미리보기 → 복사 → 검증(SHA-256·크기) → 전환 순서입니다. 전환 전에 실패하면 파일은 원래 저장소에서 그대로 열리고, 다시 실행해도 중복이 생기지 않습니다.
          원본은 남기며, 끝난 뒤 확인하고 "원본 지우기"를 따로 눌러야 지웁니다.
        </p>
        <div className="admin-storage-move-row">
          <FormField label="보낼 저장소"><Select value={move.from} options={backendOptions} onChange={(e) => { setMove({ ...move, from: e.target.value }); setPreview(null); }} /></FormField>
          <FormField label="받을 저장소"><Select value={move.to} placeholder="고르세요" options={backendOptions.filter((b) => b.value !== move.from)} onChange={(e) => { setMove({ ...move, to: e.target.value }); setPreview(null); }} /></FormField>
          <FormField label="범위">
            <Select value={move.scope} onChange={(e) => { setMove({ ...move, scope: e.target.value }); setPreview(null); }}
              options={[{ value: "", label: "모든 파일" }, ...modules.map((m) => ({ value: m, label: `모듈 ${m}` })), ...o.kinds.map((k) => ({ value: k.scope, label: k.label }))]} />
          </FormField>
        </div>
        <div className="admin-status-actions">
          <Button size="sm" type="button" disabled={moveBusy || !move.to || Boolean(watching)} onClick={() => void doPreview()}>미리보기</Button>
          <Button size="sm" variant="primary" type="button" disabled={moveBusy || !preview?.canRun || Boolean(watching)} onClick={() => void doStart()}>옮기기 시작</Button>
        </div>
        {moveError && <p className="admin-status-err-text" role="alert">{moveError}</p>}
        {preview && (
          <div className="admin-storage-preview" aria-label="옮기기 미리보기">
            <p>
              <strong>{name(move.from)} → {name(move.to)}</strong>: 파일 {preview.total}개 ({bytes(preview.bytes)}) — 옮김 {preview.toMove}, 받을 곳에 이미 있음 {preview.targetHasCopy}, 원본 없음 {preview.sourceMissing}
            </p>
            {preview.problems.map((p) => <p key={p} className="admin-status-err-text">{p}</p>)}
            {!preview.canRun && preview.total === 0 && <p className="admin-status-muted">옮길 파일이 없습니다.</p>}
            {preview.sample.length > 0 && (
              <div className="admin-table-wrap admin-status-table-wrap">
                <table className="admin-table admin-status-table">
                  <thead><tr><th>파일 키</th><th>종류</th><th>크기</th><th>처리</th></tr></thead>
                  <tbody>
                    {preview.sample.map((it) => (
                      <tr key={it.ref}><td><code className="admin-status-path">{it.key}</code>{!it.registered && <span className="admin-status-muted"> (예전 영수증 키)</span>}</td><td>{it.module}:{it.kind}</td><td>{bytes(it.sizeBytes)}</td><td>{ITEM_STATE[it.state]}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        <p className="admin-status-card-title">최근 옮기기 작업</p>
        {o.moves.length === 0 ? <p className="admin-status-muted">아직 없습니다.</p> : (
          <ul className="admin-status-list admin-storage-jobs">
            {o.moves.map((j) => {
              const [text, tone] = JOB_STATUS[j.status];
              return (
                <li key={j.id}>
                  <Pill tone={tone}>{text}</Pill> {name(j.from)} → {name(j.to)}{j.module ? ` · ${j.kind ? `${j.module}:${j.kind}` : j.module}` : ""}
                  <span className="admin-status-muted"> · {when(j.createdAt)}</span>
                  {j.status === "running" && <span> · {PHASE_TEXT[j.phase ?? ""] ?? j.phase} {j.done}/{j.total}</span>}
                  {j.result && j.status === "done" && (
                    <span className="admin-status-muted"> · 전환 {j.result.switched.length} (복사 {j.result.copied}, 이미 있음 {j.result.alreadyOnTarget}, 원본 없음 {j.result.skippedMissing.length})
                      {j.sourceCleanup === "kept" ? " · 원본 남김" : j.sourceCleanup === "deleted" ? " · 원본 지움" : j.sourceCleanup === "partial" ? " · 원본 일부 남음" : ""}</span>
                  )}
                  {j.error && <div className={j.status === "done" ? "admin-status-muted" : "admin-status-err-text"}>{j.error}</div>}
                  {j.status === "done" && j.sourceCleanup === "kept" && (
                    <div><Button size="sm" variant="ghost" type="button" onClick={() => void askCleanup(j)}>원본 지우기…</Button></div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <Modal open={cleanup !== null} onClose={() => setCleanup(null)} title="원본 지우기" size="sm">
        {cleanup && (
          <>
            <p>
              {name(cleanup.job.from)}에서 원본 {cleanup.deletable}개를 지웁니다. 지우기 전에 파일마다 {name(cleanup.job.to)}의 파일이 옮길 때와 같은지 다시 확인했습니다.
              {cleanup.kept > 0 && ` ${cleanup.kept}개는 확인되지 않아 남깁니다.`}
            </p>
            {cleanup.errors.slice(0, 5).map((e) => <p key={e} className="admin-status-err-text">{e}</p>)}
            <div className="admin-modal-actions">
              <Button size="sm" type="button" onClick={() => setCleanup(null)}>취소</Button>
              <Button size="sm" variant="danger" type="button" disabled={cleanup.deletable === 0} onClick={() => void doCleanup()}>지우기</Button>
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
