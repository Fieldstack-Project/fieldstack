import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Alert, Button, Icon, Select, Spinner, Textarea } from "@fieldstack/controls";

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
  runText,
  skippedText,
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
import { detailLayout, type SideSection } from "./detailLayout";
import { t } from "./i18n";
import { BookSection } from "./MediaBooks";
import { EntryFormModal, LinkFormModal, OwnedFormModal, RunFormModal, StartFormModal } from "./MediaForms";
import { InfoSection } from "./MediaInfo";
import { UndoBar, WorkFormModal, WorkPoster, type UndoState } from "./MediaParts";
import { SeriesProgressLine, SeriesSection, useSeries } from "./MediaSeries";
import { WatchSection } from "./MediaWatch";

import { isMovieEntry, isWatched, reachedEnd } from "../types/series";

/**
 * 두 칸으로 나누는 화면 너비(media.css 의 .media-cols 와 같게)와 그때 한 칸의 너비.
 * 창을 조금 바꿀 때마다 칸이 옮겨 다니지 않게 몇 단계로만 본다.
 */
const COLUMN_STEPS = [
  { query: "(min-width: 1850px)", column: 770 },
  { query: "(min-width: 1640px)", column: 660 },
  { query: "(min-width: 1400px)", column: 555 },
];
const columnWidth = (): number | null => COLUMN_STEPS.find((s) => window.matchMedia(s.query).matches)?.column ?? null;

/** 한 칸의 너비. 한 줄로 쌓는 화면이면 null */
function useColumnWidth(): number | null {
  const [column, setColumn] = useState(columnWidth);
  useEffect(() => {
    const queries = COLUMN_STEPS.map((s) => window.matchMedia(s.query));
    const update = () => setColumn(columnWidth());
    queries.forEach((q) => q.addEventListener("change", update));
    return () => queries.forEach((q) => q.removeEventListener("change", update));
  }, []);
  return column;
}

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
  const [startEdit, setStartEdit] = useState<MediaEntry | null>(null);
  const [ownedEdit, setOwnedEdit] = useState<OwnedItem | "new" | null>(null);
  const [linkEdit, setLinkEdit] = useState<MediaLink | "new" | null>(null);
  const [reviewEdit, setReviewEdit] = useState<MediaReview | "new" | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const column = useColumnWidth();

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

  const series = useSeries(work, load);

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
          <Icon name="chevron-left" /> {t("detail.back")}
        </button>
        <Alert variant="warning">{t("detail.missing")}</Alert>
      </div>
    );
  }
  if (!work) {
    return (
      <div className="media-page">
        <button type="button" className="media-back" onClick={onBack}>
          <Icon name="chevron-left" /> {t("detail.back")}
        </button>
        {error ? <Alert variant="error">{error}</Alert> : <div className="media-loading"><Spinner /></div>}
      </div>
    );
  }

  const title = mainTitle(work);
  const catById = new Map(categories.map((c) => [c.id, c]));
  const entryById = new Map(work.entries.map((e) => [e.id, e]));

  const layout = column === null ? null : detailLayout(work, column);

  // ── 작품 머리 ──
  const header = (
    <header className="media-detail-head">
      <div className="media-detail-poster">
        <WorkPoster work={work} className="media-poster-lg" />
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void after(() => mediaApi.uploadPoster(work.id, f), () => undefined, t("detail.posterAdded")).catch((err: Error) => setError(err.message));
          }}
        />
        <div className="media-poster-actions">
          <Button size="sm" variant="ghost" onClick={() => fileRef.current?.click()}>
            {work.posterSource === "own" ? t("detail.posterChange") : t("detail.posterAdd")}
          </Button>
          {work.posterSource === "own" && (
            <Button size="sm" variant="ghost" onClick={() => void after(() => mediaApi.deletePoster(work.id), () => undefined).catch((err: Error) => setError(err.message))}>
              {t("detail.posterRemove")}
            </Button>
          )}
        </div>
      </div>
      <div className="media-detail-info">
        <h2 className="media-detail-title">{title}</h2>
        <dl className="media-titles">
          {work.titleKo && <><dt>{t("detail.ko")}</dt><dd>{work.titleKo}</dd></>}
          {work.titleJa && <><dt>日</dt><dd lang="ja">{work.titleJa}</dd></>}
          {work.titleEn && <><dt>EN</dt><dd lang="en">{work.titleEn}</dd></>}
          {work.aliases.length > 0 && <><dt>{t("detail.aliases")}</dt><dd>{work.aliases.join(", ")}</dd></>}
        </dl>
        <SeriesProgressLine work={work} series={series.series} />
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
          {work.tags.map((tag) => (
            <span key={tag} className="media-tag">#{tag}</span>
          ))}
        </div>
        {work.memo && <p className="media-memo">{work.memo}</p>}
        <Button size="sm" onClick={() => setEditWork(true)}>
          {t("detail.editWork")}
        </Button>
      </div>
    </header>
  );

  // ── 시청 (항목마다) ──
  const watchSection = (
    <section className="media-section" aria-labelledby="media-sec-watch">
      <div className="media-section-head">
        <h3 id="media-sec-watch" className="media-section-title">{t("detail.watch")}</h3>
        <Button size="sm" onClick={() => setEntryEdit("new")} aria-label={t("form.addEntry")}><Icon name="plus" /> {t("detail.addEntry")}</Button>
      </div>
      <ul className={`media-entries ${layout?.wideWatch ? "wide" : ""}`}>
        {work.entries.map((e) => {
          const latest = e.runs[e.runs.length - 1] ?? null;
          const open = latest && (latest.status === "watching" || latest.status === "on_hold");
          const canNext = Boolean(open) || !latest;
          const movie = isMovieEntry(e);
          const skipped = movie ? null : skippedText(latest);
          const ended = reachedEnd(e);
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
                  aria-label={t("detail.statusOf", { name: entryName(e) })}
                  value={e.status}
                  disabled={busy === e.id}
                  onChange={(ev) => void quick(e.id, () => mediaApi.setStatus(e.id, ev.target.value as WatchStatus))}
                  options={STATUS_ORDER.map((s) => ({ value: s, label: STATUS_LABEL[s] }))}
                />
              </div>
              <div className="media-entry-progress">
                <span>
                  {progressText(e) || t("detail.notWatched")}
                  {skipped && <> <span className="media-skipped">({skipped})</span></>}
                </span>
                {e.completedCount > 0 && <span className="media-done-count">{t("detail.completedTimes", { count: e.completedCount })}</span>}
                {latest && latest.runNumber > 1 && <span className="media-run-count">{t("detail.currentRun", { n: latest.runNumber })}</span>}
              </div>
              {ended && (
                <div className="media-entry-ask">
                  <span>{t("detail.reachedEnd", { total: e.series?.episodes })}</span>
                  <Button variant="primary" size="sm" loading={busy === e.id} onClick={() => void quick(e.id, () => mediaApi.setStatus(e.id, "completed"))}>
                    {t("detail.toCompleted")}
                  </Button>
                </div>
              )}
              <div className="media-entry-actions">
                {movie && (open || !isWatched(e)) && (
                  <Button variant="primary" size="sm" className="media-next-btn" loading={busy === e.id} aria-label={t("markSeenLabel", { name: entryName(e) })} onClick={() => void quick(e.id, () => mediaApi.setStatus(e.id, "completed"))}>
                    {t("markSeen")}
                  </Button>
                )}
                {!movie && canNext && (
                  <Button variant={ended ? "ghost" : "primary"} size="sm" className="media-next-btn" loading={busy === e.id} aria-label={t("nextEpisodeLabel", { name: entryName(e) })} onClick={() => void quick(e.id, () => mediaApi.next(e.id))}>
                    {t("nextEpisode")}
                  </Button>
                )}
                {!movie && canNext && !latest?.lastEpisode && (
                  <Button size="sm" variant="ghost" disabled={busy === e.id} onClick={() => setStartEdit(e)}>
                    {t("detail.startFrom")}
                  </Button>
                )}
                {canRewatch && (
                  <Button size="sm" loading={busy === e.id} onClick={() => void quick(e.id, () => mediaApi.rewatch(e.id))}>
                    {t("detail.rewatch")}
                  </Button>
                )}
                {e.lastAction && (
                  <Button size="sm" variant="ghost" disabled={busy === e.id} onClick={() => void quick(e.id, () => mediaApi.undo(e.id))}>
                    {t("detail.undoAction", { summary: e.lastAction.summary })}
                  </Button>
                )}
                <Button size="sm" variant="ghost" aria-expanded={Boolean(openRuns[e.id])} onClick={() => setOpenRuns({ ...openRuns, [e.id]: !openRuns[e.id] })}>
                  {t("detail.runs", { count: e.runs.length })}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEntryEdit(e)}>
                  {t("edit")}
                </Button>
              </div>
              {openRuns[e.id] && (
                <div className="media-runs">
                  {e.runs.length === 0 && <p className="media-hint">{t("detail.noRuns")}</p>}
                  <ol>
                    {e.runs.map((r) => (
                      <li key={r.id} className="media-run">
                        <span className="media-run-n">{t("detail.runN", { n: r.runNumber })}</span>
                        <span className={`media-run-st rs-${r.status}`}>{RUN_STATUS_LABEL[r.status]}</span>
                        <span>
                          {runText(r)}
                          {!movie && skippedText(r) && <> <span className="media-skipped">({skippedText(r)})</span></>}
                        </span>
                        <span className="media-run-dates">{r.startedOn ?? "?"} ~ {r.finishedOn ?? (r.status === "completed" ? "?" : "")}</span>
                        <button type="button" className="media-link-btn" onClick={() => setRunEdit({ entry: e, run: r })}>{t("edit")}</button>
                      </li>
                    ))}
                  </ol>
                  <Button size="sm" variant="ghost" onClick={() => setRunEdit({ entry: e, run: null })} aria-label={t("form.addPastRun")}>
                    <Icon name="plus" /> {t("detail.addPastRun")}
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );

  // ── 후기 ──
  const reviewSection = (
    <section className="media-section" aria-labelledby="media-sec-review">
      <div className="media-section-head">
        <h3 id="media-sec-review" className="media-section-title">{t("detail.reviews")}</h3>
        {reviewEdit === null && <Button size="sm" onClick={() => setReviewEdit("new")}>{t("detail.writeReview")}</Button>}
      </div>
      {reviewEdit === "new" && (
        <ReviewEditor
          review={null}
          entries={work.entries}
          onCancel={() => setReviewEdit(null)}
          onSave={(body) => after(() => mediaApi.addReview(work.id, body), () => setReviewEdit(null), t("detail.reviewSaved"))}
        />
      )}
      {work.reviews.length === 0 && reviewEdit === null && <p className="media-hint">{t("detail.noReviews")}</p>}
      <ul className="media-reviews">
        {work.reviews.map((r) =>
          reviewEdit !== null && reviewEdit !== "new" && reviewEdit.id === r.id ? (
            <li key={r.id}>
              <ReviewEditor
                review={r}
                entries={work.entries}
                onCancel={() => setReviewEdit(null)}
                onSave={(body) => after(() => mediaApi.updateReview(r.id, body), () => setReviewEdit(null), t("detail.reviewUpdated"))}
                onDelete={() => {
                  if (!window.confirm(t("detail.confirmDeleteReview"))) return Promise.resolve();
                  return after(() => mediaApi.deleteReview(r.id), () => setReviewEdit(null), t("detail.reviewDeleted"));
                }}
              />
            </li>
          ) : (
            <li key={r.id} className="media-review">
              <div className="media-review-meta">
                <span>{r.entryId && entryById.get(r.entryId) ? entryName(entryById.get(r.entryId)!) : t("wholeWork")}</span>
                <span>{formatDateTime(r.updatedAt)}</span>
                <button type="button" className="media-link-btn" onClick={() => setReviewEdit(r)}>{t("edit")}</button>
              </div>
              {r.body && <p className="media-review-body">{r.body}</p>}
              {r.memo && <p className="media-review-memo">{t("detail.memoPrefix", { memo: r.memo })}</p>}
            </li>
          ),
        )}
      </ul>
    </section>
  );

  // ── 소장 ──
  const ownedSection = (
    <section className="media-section" aria-labelledby="media-sec-owned">
      <div className="media-section-head">
        <h3 id="media-sec-owned" className="media-section-title">{t("detail.owned")}</h3>
        <Button size="sm" onClick={() => setOwnedEdit("new")} aria-label={t("form.addOwned")}><Icon name="plus" /> {t("detail.addOwned")}</Button>
      </div>
      {work.owned.length === 0 ? (
        <p className="media-hint">{t("detail.ownedHint")}</p>
      ) : (
        <ul className="media-rows">
          {work.owned.map((o) => (
            <li key={o.id} className={`media-row ${o.owned ? "" : "not-owned"}`}>
              <span className="media-badge">{OWNED_TYPE_LABEL[o.itemType]}</span>
              <span className="media-row-main">
                {o.label ?? OWNED_TYPE_LABEL[o.itemType]}
                {o.entryId && entryById.get(o.entryId) ? ` (${entryName(entryById.get(o.entryId)!)})` : ""}
              </span>
              <span className="media-row-qty">{o.quantity != null ? t("detail.quantity", { count: o.quantity }) : t("detail.quantityUnknown")}</span>
              <span className={`media-owned-flag ${o.owned ? "yes" : "no"}`}>{o.owned ? t("detail.ownedYes") : t("detail.ownedNo")}</span>
              {o.store && <span className="media-row-sub">{o.store}</span>}
              <button type="button" className="media-link-btn" onClick={() => setOwnedEdit(o)}>{t("edit")}</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  // ── 링크 ──
  const linkSection = (
    <section className="media-section" aria-labelledby="media-sec-links">
      <div className="media-section-head">
        <h3 id="media-sec-links" className="media-section-title">{t("detail.links")}</h3>
        <Button size="sm" onClick={() => setLinkEdit("new")} aria-label={t("form.addLink")}><Icon name="plus" /> {t("detail.addLink")}</Button>
      </div>
      {work.links.length === 0 ? (
        <p className="media-hint">{t("detail.linksHint")}</p>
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
              <button type="button" className="media-link-btn" onClick={() => setLinkEdit(l)}>{t("edit")}</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  const infoSections = (
    <>
      <WatchSection work={work} onChanged={load} />
      <InfoSection work={work} title={title} onChanged={load} />
    </>
  );

  const side: Record<SideSection, ReactNode> = {
    books: <BookSection key="books" work={work} title={title} onChanged={load} />,
    owned: <Fragment key="owned">{ownedSection}</Fragment>,
    links: <Fragment key="links">{linkSection}</Fragment>,
  };
  const below = layout ? layout.below : (["books", "owned", "links"] as const);

  return (
    <div className="media-page">
      <button type="button" className="media-back" onClick={onBack}>
        <Icon name="chevron-left" /> {t("detail.back")}
      </button>

      {error && <Alert variant="error" onClose={() => setError(null)}>{error}</Alert>}
      {notice && <Alert variant="success" onClose={() => setNotice(null)}>{notice}</Alert>}

      {(!layout || layout.plain) && header}
      {!layout ? (
        <>
          {watchSection}
          {infoSections}
        </>
      ) : layout.plain ? (
        <>
          {layout.wideWatch && watchSection}
          <div className="media-cols">
            <div>
              {!layout.wideWatch && watchSection}
              {reviewSection}
            </div>
            <div>
              {infoSections}
              {layout.right.map((name) => side[name])}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="media-cols">
            <div>
              {header}
              {!layout.wideWatch && watchSection}
              {layout.left.map((name) => side[name])}
            </div>
            <div>
              {infoSections}
              {layout.right.map((name) => side[name])}
            </div>
          </div>
          {layout.wideWatch && watchSection}
        </>
      )}

      <SeriesSection key={work.id} work={work} state={series} />

      {!layout?.plain && (
        <div className={below.length > 0 ? "media-cols" : ""}>
          <div>{reviewSection}</div>
          {below.length > 0 && <div>{below.map((name) => side[name])}</div>}
        </div>
      )}

      <div className="media-danger">
        <Button
          variant="danger"
          size="sm"
          onClick={() => {
            if (!window.confirm(t("detail.confirmDeleteWork", { title }))) return;
            void mediaApi.deleteWork(work.id).then(onBack, (err: Error) => setError(err.message));
          }}
        >
          {t("detail.deleteWork")}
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
          setNotice(t("detail.workUpdated"));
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
                if (!window.confirm(t("detail.confirmDeleteEntry", { name: entryName(entryEdit) }))) return Promise.resolve();
                return after(() => mediaApi.deleteEntry(entryEdit.id), () => setEntryEdit(null), t("detail.entryDeleted"));
              }
            : undefined
        }
      />
      <StartFormModal
        open={startEdit !== null}
        start={startEdit?.runs[startEdit.runs.length - 1]?.startEpisode ?? null}
        onClose={() => setStartEdit(null)}
        onSave={(n) => {
          const run = startEdit!.runs[startEdit!.runs.length - 1];
          return after(() => (run ? mediaApi.updateRun(run.id, { startEpisode: n }) : mediaApi.startFrom(startEdit!.id, n)), () => setStartEdit(null));
        }}
      />
      <RunFormModal
        open={runEdit !== null}
        run={runEdit?.run ?? null}
        movie={runEdit !== null && isMovieEntry(runEdit.entry)}
        onClose={() => setRunEdit(null)}
        onSave={(body) =>
          after(() => (runEdit?.run ? mediaApi.updateRun(runEdit.run.id, body) : mediaApi.addRun(runEdit!.entry.id, body)), () => setRunEdit(null))
        }
        onDelete={
          runEdit?.run
            ? () => {
                const r = runEdit.run!;
                if (!window.confirm(t("detail.confirmDeleteRun", { n: r.runNumber }))) return Promise.resolve();
                return after(() => mediaApi.deleteRun(r.id), () => setRunEdit(null), t("detail.runDeleted"));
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

  const run = async (fn: () => Promise<void>) => {
    setSaving(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (!body.trim() && !memo.trim()) {
      setError(t("detail.reviewEmpty"));
      return;
    }
    await run(() => onSave({ entryId: entryId || null, body, memo }));
  };

  return (
    <div className="media-review-editor">
      {error && <Alert variant="error">{error}</Alert>}
      <Select
        aria-label={t("detail.reviewTarget")}
        value={entryId}
        onChange={(e) => setEntryId(e.target.value)}
        options={[{ value: "", label: t("wholeWork") }, ...entries.map((e) => ({ value: e.id, label: entryName(e) }))]}
      />
      <Textarea aria-label={t("detail.review")} placeholder={t("detail.reviewPlaceholder")} rows={6} value={body} onChange={(e) => setBody(e.target.value)} />
      <Textarea aria-label={t("form.memo")} placeholder={t("detail.memoPlaceholder")} rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
      <div className="media-editor-actions">
        {onDelete && (
          <Button variant="danger" size="sm" disabled={saving} onClick={() => void run(onDelete)}>
            {t("delete")}
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {t("cancel")}
        </Button>
        <Button variant="primary" size="sm" loading={saving} onClick={() => void save()}>
          {t("save")}
        </Button>
      </div>
    </div>
  );
}
