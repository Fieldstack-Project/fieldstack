import { useCallback, useEffect, useRef, useState } from "react";

import { Alert, Button, Select, Spinner, Textarea } from "@fieldstack/controls";

import { formatDateTime } from "../../../apps/web/src/lib/displayPrefs";

import {
  ENTRY_TYPE_LABEL,
  KIND_LABEL,
  LINK_TYPE_LABEL,
  OWNED_TYPE_LABEL,
  RUN_STATUS_LABEL,
  STATUS_LABEL,
  STATUS_ORDER,
  entryName,
  mainTitle,
  mediaApi,
  progressText,
  type MediaCategory,
  type MediaEntry,
  type MediaLink,
  type MediaReview,
  type MediaWorkDetail,
  type OwnedItem,
  type ProgressResult,
  type WatchRun,
  type WatchStatus,
} from "./api";
import { EntryFormModal, LinkFormModal, OwnedFormModal, RunFormModal } from "./MediaForms";
import { PosterImg, UndoBar, WorkFormModal, type UndoState } from "./MediaParts";

type RunEdit = { entry: MediaEntry; run: WatchRun | null };

export function MediaDetail({ workId, onBack }: { workId: string; onBack: () => void }) {
  const [work, setWork] = useState<MediaWorkDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [categories, setCategories] = useState<MediaCategory[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [undo, setUndo] = useState<UndoState | null>(null);
  const [openRuns, setOpenRuns] = useState<Record<string, boolean>>({});
  const [editWork, setEditWork] = useState(false);
  const [entryEdit, setEntryEdit] = useState<MediaEntry | "new" | null>(null);
  const [runEdit, setRunEdit] = useState<RunEdit | null>(null);
  const [ownedEdit, setOwnedEdit] = useState<OwnedItem | "new" | null>(null);
  const [linkEdit, setLinkEdit] = useState<MediaLink | "new" | null>(null);
  const [reviewEdit, setReviewEdit] = useState<MediaReview | "new" | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const [w, cats] = await Promise.all([mediaApi.getWork(workId), mediaApi.listCategories()]);
      setWork(w);
      setCategories(cats);
      setError(null);
    } catch (e) {
      const msg = (e as Error).message;
      if (/찾을 수 없/.test(msg)) setMissing(true);
      else setError(msg);
    }
  }, [workId]);

  useEffect(() => {
    void load();
  }, [load]);

  const replaceEntry = (entry: MediaEntry) =>
    setWork((w) => (w ? { ...w, entries: w.entries.map((e) => (e.id === entry.id ? entry : e)) } : w));

  const quick = async (entryId: string, fn: () => Promise<ProgressResult>) => {
    setBusy(entryId);
    setError(null);
    try {
      const r = await fn();
      replaceEntry(r.entry);
      setUndo({ entryId, message: r.message, canUndo: r.entry.lastAction !== null });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  /** 고친 뒤 상세를 다시 읽음 (창 닫기 포함) */
  const after = async (fn: () => Promise<unknown>, close: () => void, message?: string) => {
    await fn();
    close();
    await load();
    if (message) setNotice(message);
  };

  if (missing) {
    return (
      <div className="media-page">
        <button type="button" className="media-back" onClick={onBack}>
          ← 목록
        </button>
        <Alert variant="warning">작품을 찾을 수 없습니다. 지워졌거나 다른 계정의 작품입니다.</Alert>
      </div>
    );
  }
  if (!work) {
    return (
      <div className="media-page">
        <button type="button" className="media-back" onClick={onBack}>
          ← 목록
        </button>
        {error ? <Alert variant="error">{error}</Alert> : <div className="media-loading"><Spinner /></div>}
      </div>
    );
  }

  const title = mainTitle(work);
  const catById = new Map(categories.map((c) => [c.id, c]));
  const entryById = new Map(work.entries.map((e) => [e.id, e]));

  return (
    <div className="media-page">
      <button type="button" className="media-back" onClick={onBack}>
        ← 목록
      </button>

      {/* ── 작품 머리 ── */}
      <header className="media-detail-head">
        <div className="media-detail-poster">
          {work.hasPoster ? (
            <PosterImg workId={work.id} version={work.updatedAt} title={title} className="media-poster-lg" />
          ) : (
            <div className="media-poster media-poster-empty media-poster-lg" aria-hidden="true">
              {work.kind === "movie" ? "🎞" : "📺"}
            </div>
          )}
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void after(() => mediaApi.uploadPoster(work.id, f), () => undefined, "포스터를 넣었습니다.").catch((err: Error) => setError(err.message));
            }}
          />
          <div className="media-poster-actions">
            <Button size="sm" variant="ghost" onClick={() => fileRef.current?.click()}>
              {work.hasPoster ? "포스터 바꾸기" : "포스터 넣기"}
            </Button>
            {work.hasPoster && (
              <Button size="sm" variant="ghost" onClick={() => void after(() => mediaApi.deletePoster(work.id), () => undefined).catch((err: Error) => setError(err.message))}>
                빼기
              </Button>
            )}
          </div>
        </div>
        <div className="media-detail-info">
          <h2 className="media-detail-title">{title}</h2>
          <dl className="media-titles">
            {work.titleKo && <><dt>한</dt><dd>{work.titleKo}</dd></>}
            {work.titleJa && <><dt>日</dt><dd lang="ja">{work.titleJa}</dd></>}
            {work.titleEn && <><dt>EN</dt><dd lang="en">{work.titleEn}</dd></>}
            {work.aliases.length > 0 && <><dt>별칭</dt><dd>{work.aliases.join(", ")}</dd></>}
          </dl>
          <div className="media-tags">
            <span className="media-badge">{KIND_LABEL[work.kind]}</span>
            {work.categoryIds.map((id) => {
              const c = catById.get(id);
              return c ? (
                <span key={id} className="media-cat-badge" style={{ borderColor: c.color ?? undefined, color: c.color ?? undefined }}>
                  {c.name}
                </span>
              ) : null;
            })}
            {work.tags.map((t) => (
              <span key={t} className="media-tag">#{t}</span>
            ))}
          </div>
          {work.memo && <p className="media-memo">{work.memo}</p>}
          <Button size="sm" onClick={() => setEditWork(true)}>
            작품 정보 고치기
          </Button>
        </div>
      </header>

      {error && <Alert variant="error" onClose={() => setError(null)}>{error}</Alert>}
      {notice && <Alert variant="success" onClose={() => setNotice(null)}>{notice}</Alert>}

      {/* ── 시청 (항목마다) ── */}
      <section className="media-section" aria-labelledby="media-sec-watch">
        <div className="media-section-head">
          <h3 id="media-sec-watch" className="media-section-title">시청</h3>
          <Button size="sm" onClick={() => setEntryEdit("new")}>+ 항목</Button>
        </div>
        <ul className="media-entries">
          {work.entries.map((e) => {
            const latest = e.runs[e.runs.length - 1] ?? null;
            const open = latest && (latest.status === "watching" || latest.status === "on_hold");
            const canNext = Boolean(open) || !latest;
            const canRewatch = latest !== null && (latest.status === "completed" || latest.status === "stopped");
            return (
              <li key={e.id} className={`media-entry st-${e.status}`}>
                <div className="media-entry-head">
                  <div className="media-entry-name">
                    <span>{entryName(e)}</span>
                    <span className="media-badge">{ENTRY_TYPE_LABEL[e.entryType]}</span>
                  </div>
                  <Select
                    className="media-status-select"
                    aria-label={`${entryName(e)} 상태`}
                    value={e.status}
                    disabled={busy === e.id}
                    onChange={(ev) => void quick(e.id, () => mediaApi.setStatus(e.id, ev.target.value as WatchStatus))}
                    options={STATUS_ORDER.map((s) => ({ value: s, label: STATUS_LABEL[s] }))}
                  />
                </div>
                <div className="media-entry-progress">
                  <span>{progressText(e) || "아직 안 봄"}</span>
                  {e.completedCount > 0 && <span className="media-done-count">완료 {e.completedCount}번</span>}
                  {latest && latest.runNumber > 1 && <span className="media-run-count">지금 {latest.runNumber}회차</span>}
                </div>
                <div className="media-entry-actions">
                  {canNext && (
                    <Button variant="primary" size="sm" className="media-next-btn" loading={busy === e.id} aria-label={`${entryName(e)} 다음 화 기록`} onClick={() => void quick(e.id, () => mediaApi.next(e.id))}>
                      +1화
                    </Button>
                  )}
                  {canRewatch && (
                    <Button size="sm" loading={busy === e.id} onClick={() => void quick(e.id, () => mediaApi.rewatch(e.id))}>
                      다시 보기
                    </Button>
                  )}
                  {e.lastAction && (
                    <Button size="sm" variant="ghost" disabled={busy === e.id} onClick={() => void quick(e.id, () => mediaApi.undo(e.id))}>
                      되돌리기 ({e.lastAction.summary})
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" aria-expanded={Boolean(openRuns[e.id])} onClick={() => setOpenRuns({ ...openRuns, [e.id]: !openRuns[e.id] })}>
                    회차 {e.runs.length}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEntryEdit(e)}>
                    고치기
                  </Button>
                </div>
                {openRuns[e.id] && (
                  <div className="media-runs">
                    {e.runs.length === 0 && <p className="media-hint">아직 시청 기록이 없습니다.</p>}
                    <ol>
                      {e.runs.map((r) => (
                        <li key={r.id} className="media-run">
                          <span className="media-run-n">{r.runNumber}회차</span>
                          <span className={`media-run-st rs-${r.status}`}>{RUN_STATUS_LABEL[r.status]}</span>
                          <span>{r.lastEpisode != null ? `${r.lastEpisode}화` : "화수 미상"}</span>
                          <span className="media-run-dates">{r.startedOn ?? "?"} ~ {r.finishedOn ?? (r.status === "completed" ? "?" : "")}</span>
                          <button type="button" className="media-link-btn" onClick={() => setRunEdit({ entry: e, run: r })}>고치기</button>
                        </li>
                      ))}
                    </ol>
                    <Button size="sm" variant="ghost" onClick={() => setRunEdit({ entry: e, run: null })}>
                      + 지난 시청 기록
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {/* ── 후기 ── */}
      <section className="media-section" aria-labelledby="media-sec-review">
        <div className="media-section-head">
          <h3 id="media-sec-review" className="media-section-title">후기</h3>
          {reviewEdit === null && <Button size="sm" onClick={() => setReviewEdit("new")}>후기 쓰기</Button>}
        </div>
        {reviewEdit === "new" && (
          <ReviewEditor
            review={null}
            entries={work.entries}
            onCancel={() => setReviewEdit(null)}
            onSave={(body) => after(() => mediaApi.addReview(work.id, body), () => setReviewEdit(null), "후기를 저장했습니다.")}
          />
        )}
        {work.reviews.length === 0 && reviewEdit === null && <p className="media-hint">아직 후기가 없습니다.</p>}
        <ul className="media-reviews">
          {work.reviews.map((r) =>
            reviewEdit !== null && reviewEdit !== "new" && reviewEdit.id === r.id ? (
              <li key={r.id}>
                <ReviewEditor
                  review={r}
                  entries={work.entries}
                  onCancel={() => setReviewEdit(null)}
                  onSave={(body) => after(() => mediaApi.updateReview(r.id, body), () => setReviewEdit(null), "후기를 고쳤습니다.")}
                  onDelete={() => {
                    if (!window.confirm("이 후기를 지울까요?")) return Promise.resolve();
                    return after(() => mediaApi.deleteReview(r.id), () => setReviewEdit(null), "후기를 지웠습니다.");
                  }}
                />
              </li>
            ) : (
              <li key={r.id} className="media-review">
                <div className="media-review-meta">
                  <span>{r.entryId && entryById.get(r.entryId) ? entryName(entryById.get(r.entryId)!) : "작품 전체"}</span>
                  <span>{formatDateTime(r.updatedAt)}</span>
                  <button type="button" className="media-link-btn" onClick={() => setReviewEdit(r)}>고치기</button>
                </div>
                {r.body && <p className="media-review-body">{r.body}</p>}
                {r.memo && <p className="media-review-memo">메모: {r.memo}</p>}
              </li>
            ),
          )}
        </ul>
      </section>

      {/* ── 소장 ── */}
      <section className="media-section" aria-labelledby="media-sec-owned">
        <div className="media-section-head">
          <h3 id="media-sec-owned" className="media-section-title">소장</h3>
          <Button size="sm" onClick={() => setOwnedEdit("new")}>+ 소장</Button>
        </div>
        {work.owned.length === 0 ? (
          <p className="media-hint">시청과 따로 기록합니다 — 에피소드 구매·종이책·전자책·굿즈·디스크.</p>
        ) : (
          <ul className="media-rows">
            {work.owned.map((o) => (
              <li key={o.id} className={`media-row ${o.owned ? "" : "not-owned"}`}>
                <span className="media-badge">{OWNED_TYPE_LABEL[o.itemType]}</span>
                <span className="media-row-main">
                  {o.label ?? OWNED_TYPE_LABEL[o.itemType]}
                  {o.entryId && entryById.get(o.entryId) ? ` (${entryName(entryById.get(o.entryId)!)})` : ""}
                </span>
                <span className="media-row-qty">{o.quantity != null ? `${o.quantity}개` : "수량 미상"}</span>
                <span className={`media-owned-flag ${o.owned ? "yes" : "no"}`}>{o.owned ? "보유" : "미보유"}</span>
                {o.store && <span className="media-row-sub">{o.store}</span>}
                <button type="button" className="media-link-btn" onClick={() => setOwnedEdit(o)}>고치기</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* ── 링크 ── */}
      <section className="media-section" aria-labelledby="media-sec-links">
        <div className="media-section-head">
          <h3 id="media-sec-links" className="media-section-title">링크</h3>
          <Button size="sm" onClick={() => setLinkEdit("new")}>+ 링크</Button>
        </div>
        {work.links.length === 0 ? (
          <p className="media-hint">OTT별 시청 링크, 일반판·무삭제판 같은 버전, 원작·위키 링크.</p>
        ) : (
          <ul className="media-rows">
            {work.links.map((l) => (
              <li key={l.id} className="media-row">
                <span className="media-badge">{LINK_TYPE_LABEL[l.linkType]}</span>
                <a className="media-row-main" href={l.url} target="_blank" rel="noopener noreferrer">
                  {l.label ?? l.url}
                </a>
                {l.version && <span className="media-row-sub">{l.version}</span>}
                {l.entryId && entryById.get(l.entryId) && <span className="media-row-sub">{entryName(entryById.get(l.entryId)!)}</span>}
                <button type="button" className="media-link-btn" onClick={() => setLinkEdit(l)}>고치기</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="media-danger">
        <Button
          variant="danger"
          size="sm"
          onClick={() => {
            if (!window.confirm(`"${title}"을(를) 지울까요? 항목·시청 기록·후기·소장·링크·포스터가 모두 지워집니다.`)) return;
            void mediaApi.deleteWork(work.id).then(onBack, (err: Error) => setError(err.message));
          }}
        >
          작품 지우기
        </Button>
      </div>

      <UndoBar state={undo} onClose={() => setUndo(null)} onUndo={(entryId) => void quick(entryId, () => mediaApi.undo(entryId))} />

      <WorkFormModal
        open={editWork}
        onClose={() => setEditWork(false)}
        categories={categories}
        work={work}
        onSaved={(w) => {
          setWork(w);
          setEditWork(false);
          setNotice("작품 정보를 고쳤습니다.");
        }}
      />
      <EntryFormModal
        open={entryEdit !== null}
        entry={entryEdit === "new" ? null : entryEdit}
        onClose={() => setEntryEdit(null)}
        onSave={(body) =>
          after(() => (entryEdit === "new" || entryEdit === null ? mediaApi.addEntry(work.id, body) : mediaApi.updateEntry(entryEdit.id, body)), () => setEntryEdit(null))
        }
        onDelete={
          entryEdit && entryEdit !== "new"
            ? () => {
                if (!window.confirm(`${entryName(entryEdit)}을(를) 지울까요? 이 항목의 회차 기록도 지워집니다.`)) return Promise.resolve();
                return after(() => mediaApi.deleteEntry(entryEdit.id), () => setEntryEdit(null), "항목을 지웠습니다.");
              }
            : undefined
        }
      />
      <RunFormModal
        open={runEdit !== null}
        run={runEdit?.run ?? null}
        onClose={() => setRunEdit(null)}
        onSave={(body) =>
          after(() => (runEdit?.run ? mediaApi.updateRun(runEdit.run.id, body) : mediaApi.addRun(runEdit!.entry.id, body)), () => setRunEdit(null))
        }
        onDelete={
          runEdit?.run
            ? () => {
                const r = runEdit.run!;
                if (!window.confirm(`${r.runNumber}회차 기록을 지울까요? 지우면 되살릴 수 없습니다.`)) return Promise.resolve();
                return after(() => mediaApi.deleteRun(r.id), () => setRunEdit(null), "회차 기록을 지웠습니다.");
              }
            : undefined
        }
      />
      <OwnedFormModal
        open={ownedEdit !== null}
        item={ownedEdit === "new" ? null : ownedEdit}
        entries={work.entries}
        onClose={() => setOwnedEdit(null)}
        onSave={(body) =>
          after(() => (ownedEdit === "new" || ownedEdit === null ? mediaApi.addOwned(work.id, body) : mediaApi.updateOwned(ownedEdit.id, body)), () => setOwnedEdit(null))
        }
        onDelete={ownedEdit && ownedEdit !== "new" ? () => after(() => mediaApi.deleteOwned(ownedEdit.id), () => setOwnedEdit(null)) : undefined}
      />
      <LinkFormModal
        open={linkEdit !== null}
        link={linkEdit === "new" ? null : linkEdit}
        entries={work.entries}
        onClose={() => setLinkEdit(null)}
        onSave={(body) =>
          after(() => (linkEdit === "new" || linkEdit === null ? mediaApi.addLink(work.id, body) : mediaApi.updateLink(linkEdit.id, body)), () => setLinkEdit(null))
        }
        onDelete={linkEdit && linkEdit !== "new" ? () => after(() => mediaApi.deleteLink(linkEdit.id), () => setLinkEdit(null)) : undefined}
      />
    </div>
  );
}

// ── 후기 쓰기 (창이 아니라 그 자리에서 — 휴대폰에서 길게 쓰기 편하게) ──────────

function ReviewEditor({
  review,
  entries,
  onSave,
  onCancel,
  onDelete,
}: {
  review: MediaReview | null;
  entries: MediaEntry[];
  onSave: (body: { entryId: string | null; body: string; memo: string }) => Promise<void>;
  onCancel: () => void;
  onDelete?: () => Promise<void>;
}) {
  const [entryId, setEntryId] = useState(review?.entryId ?? "");
  const [body, setBody] = useState(review?.body ?? "");
  const [memo, setMemo] = useState(review?.memo ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (!body.trim() && !memo.trim()) {
      setError("후기나 메모를 적어 주세요.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave({ entryId: entryId || null, body, memo });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="media-review-editor">
      {error && <Alert variant="error">{error}</Alert>}
      <Select
        aria-label="후기 대상"
        value={entryId}
        onChange={(e) => setEntryId(e.target.value)}
        options={[{ value: "", label: "작품 전체" }, ...entries.map((e) => ({ value: e.id, label: entryName(e) }))]}
      />
      <Textarea aria-label="후기" placeholder="자유롭게 적어 주세요" rows={6} value={body} onChange={(e) => setBody(e.target.value)} />
      <Textarea aria-label="메모" placeholder="메모 (선택)" rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
      <div className="media-editor-actions">
        {onDelete && (
          <Button variant="danger" size="sm" disabled={saving} onClick={() => void onDelete()}>
            지우기
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={onCancel}>
          취소
        </Button>
        <Button variant="primary" size="sm" loading={saving} onClick={() => void save()}>
          저장
        </Button>
      </div>
    </div>
  );
}
