import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "./media.css";

import { Alert, Button, EmptyState, Icon, SearchInput, Spinner } from "@fieldstack/controls";

import { registerModuleLocale } from "../../../apps/web/src/i18n/registerModuleLocale";

import {
  BOOK_TYPE_LABEL,
  KIND_LABEL,
  STATUS_LABEL,
  bookCount,
  entryName,
  mainTitle,
  mediaApi,
  originalLine,
  progressText,
  skippedText,
  type MediaCategory,
  type MediaEntry,
  type MediaWorkSummary,
  type WatchStatus,
  type WorkKind,
} from "./api";
import { t } from "./i18n";
import { MediaAdd } from "./MediaAdd";
import { MediaBooks } from "./MediaBooks";
import { MediaCards, loadViewMode, saveViewMode, type MediaViewMode } from "./MediaCards";
import { MediaDetail } from "./MediaDetail";
import { MediaImport } from "./MediaImport";
import { InfoCredits, MediaInfoBulk } from "./MediaInfo";
import { SortSelect, WORK_SORT_KEY, loadSort, saveSort } from "./MediaSort";
import { CategoryModal, UndoBar, WorkPoster, type UndoState } from "./MediaParts";
import koLocale from "./locales/ko.json";
import enLocale from "./locales/en.json";

import { WORK_SORTS, type WorkSort } from "../types/index";

import { isMovieEntry } from "../types/series";

registerModuleLocale("media", koLocale, enLocale);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function MediaView({ subRoute }: { subRoute: string }) {
  // 언어를 바꾸면 모듈 화면 전체를 다시 그린다 (아래 화면들은 ./i18n의 t를 씀)
  useTranslation("media");
  const workId = UUID.test(subRoute) ? subRoute : null;
  // key: 다른 작품으로 옮기면(시리즈 카드의 링크) 열어 둔 창·쓰던 후기·"없는 작품" 표시가 따라가지 않게 새로 연다
  if (workId) return <MediaDetail key={workId} workId={workId} onBack={() => (window.location.hash = "#media")} />;
  if (subRoute === "import") return <MediaImport onBack={() => (window.location.hash = "#media")} />;
  if (subRoute === "books") return <MediaBooks />;
  if (subRoute === "info") return <MediaInfoBulk onBack={() => (window.location.hash = "#media")} />;
  return <MediaList />;
}

type StatusFilter = WatchStatus | "all";
const FILTERS: StatusFilter[] = ["all", "watching", "planned", "on_hold", "waiting_sequel", "completed"];

function MediaList() {
  const [works, setWorks] = useState<MediaWorkSummary[] | null>(null);
  const [categories, setCategories] = useState<MediaCategory[]>([]);
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [kind, setKind] = useState<WorkKind | "all">("all");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [undo, setUndo] = useState<UndoState | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [showCats, setShowCats] = useState(false);
  const [sort, setSort] = useState<WorkSort>(() => loadSort(WORK_SORT_KEY, WORK_SORTS));
  const [view, setView] = useState<MediaViewMode>(loadViewMode);

  // 검색·거르기를 빠르게 바꾸면 앞 요청의 답이 나중에 올 수 있다 — 마지막 것만 보여 준다
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const [list, cats] = await Promise.all([
        mediaApi.listWorks({ q: query || undefined, status: status === "all" ? undefined : status, kind: kind === "all" ? undefined : kind, sort }),
        mediaApi.listCategories(),
      ]);
      if (mine !== turn.current) return;
      setWorks(list);
      setCategories(cats);
      setError(null);
    } catch (e) {
      if (mine === turn.current) setError((e as Error).message);
    }
  }, [query, status, kind, sort]);

  useEffect(() => {
    void load();
  }, [load]);

  // 시청 중인 항목 (빠른 +1화)
  const watching = useMemo(() => {
    const out: { work: MediaWorkSummary; entry: MediaEntry }[] = [];
    for (const w of works ?? []) for (const e of w.entries) if (e.status === "watching") out.push({ work: w, entry: e });
    return out;
  }, [works]);

  const replaceEntry = (entry: MediaEntry) => {
    setWorks((list) => list?.map((w) => (w.id === entry.workId ? { ...w, entries: w.entries.map((e) => (e.id === entry.id ? entry : e)) } : w)) ?? null);
  };

  /** 빠른 기록 하나 → 목록의 그 항목만 바꾸고, 아래 띠에 결과와 "되돌리기" */
  const quick = async (entryId: string, fn: () => Promise<{ entry: MediaEntry; message: string }>) => {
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

  const catById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);

  return (
    <div className="media-page">
      <div className="media-header">
        <h2>{t("title")}</h2>
        <div className="media-header-actions">
          <Button variant="ghost" size="sm" onClick={() => (window.location.hash = "#media/books")}>
            {t("book.title")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => (window.location.hash = "#media/info")}>
            {t("info.find")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => (window.location.hash = "#media/import")}>
            {t("import.open")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setShowCats(true)}>
            {t("categories.title")}
          </Button>
          <Button variant="primary" className="media-add-btn" onClick={() => setShowAdd(true)} aria-label={t("form.addWork")}>
            <Icon name="plus" /> {t("list.addWork")}
          </Button>
        </div>
      </div>

      <SearchInput
        className="media-search"
        placeholder={t("list.searchPlaceholder")}
        aria-label={t("list.searchLabel")}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onSearch={setQuery}
        onClear={() => setQ("")}
      />

      <div className="media-filters" role="group" aria-label={t("list.filterLabel")}>
        {FILTERS.map((f) => (
          <button key={f} type="button" className={`media-chip ${status === f ? "on" : ""}`} aria-pressed={status === f} onClick={() => setStatus(f)}>
            {f === "all" ? t("list.all") : STATUS_LABEL[f]}
          </button>
        ))}
        <span className="media-filter-sep" aria-hidden="true" />
        {(["all", "series", "movie"] as const).map((k) => (
          <button key={k} type="button" className={`media-chip ${kind === k ? "on" : ""}`} aria-pressed={kind === k} onClick={() => setKind(k)}>
            {k === "all" ? t("list.allKinds") : KIND_LABEL[k]}
          </button>
        ))}
        <SortSelect
          className="media-view-switch"
          value={sort}
          sorts={WORK_SORTS}
          onChange={(s) => {
            setSort(s);
            saveSort(WORK_SORT_KEY, s);
          }}
        />
        <div className="media-seg" role="group" aria-label={t("cards.viewLabel")}>
          {(["cards", "list"] as const).map((v) => (
            <button
              key={v}
              type="button"
              className={view === v ? "on" : ""}
              aria-pressed={view === v}
              onClick={() => {
                setView(v);
                saveViewMode(v);
              }}
            >
              {t(`cards.${v}`)}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <Alert variant="error" onClose={() => setError(null)}>
          {error}
        </Alert>
      )}

      {works === null ? (
        <div className="media-loading">
          <Spinner />
        </div>
      ) : (
        <>
          {watching.length > 0 && status !== "completed" && (
            <section className="media-section" aria-label={t("status.watching")}>
              <h3 className="media-section-title">{t("list.watchingTitle")}</h3>
              <ul className="media-quick-list">
                {watching.map(({ work, entry }) => (
                  <li key={entry.id} className="media-quick">
                    <a className="media-quick-title" href={`#media/${work.id}`}>
                      <span className="media-quick-work">{mainTitle(work)}</span>
                      <span className="media-quick-entry">{entryName(entry)}</span>
                    </a>
                    <span className="media-quick-progress">
                      {progressText(entry)}
                      {!isMovieEntry(entry) && skippedText(entry.runs[entry.runs.length - 1]) && (
                        <span className="media-skipped">{skippedText(entry.runs[entry.runs.length - 1])}</span>
                      )}
                    </span>
                    <Button
                      variant="primary"
                      size="sm"
                      className="media-next-btn"
                      loading={busy === entry.id}
                      aria-label={t(isMovieEntry(entry) ? "markSeenLabel" : "nextEpisodeLabel", { name: `${mainTitle(work)} ${entryName(entry)}` })}
                      onClick={() => void quick(entry.id, () => (isMovieEntry(entry) ? mediaApi.setStatus(entry.id, "completed") : mediaApi.next(entry.id)))}
                    >
                      {t(isMovieEntry(entry) ? "markSeen" : "nextEpisode")}
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {works.length === 0 ? (
            <EmptyState
              icon="clapperboard"
              title={query || status !== "all" || kind !== "all" ? t("list.noMatch") : t("list.empty")}
              description={query ? t("list.noMatchHelp") : t("list.emptyHelp")}
              action={query || status !== "all" || kind !== "all" ? undefined : { label: t("list.addWorkLong"), icon: "plus", onClick: () => setShowAdd(true) }}
            />
          ) : view === "cards" ? (
            <MediaCards works={works} catById={catById} />
          ) : (
            <ul className="media-list">
              {works.map((w) => (
                <li key={w.id}>
                  <a className="media-card" href={`#media/${w.id}`}>
                    <WorkPoster work={w} className="media-card-poster" />
                    <div className="media-card-body">
                      <div className="media-card-title">
                        <span className="media-card-name">{mainTitle(w)}</span>
                        <span className="media-badge">{KIND_LABEL[w.kind]}</span>
                        {w.categoryIds.map((id) => {
                          const c = catById.get(id);
                          return c ? (
                            <span key={id} className="media-cat-badge" style={{ borderColor: c.color ?? undefined, color: c.color ?? undefined }}>
                              {c.name}
                            </span>
                          ) : null;
                        })}
                      </div>
                      {(originalLine(w) || (w.titleEn && w.titleEn !== mainTitle(w))) && (
                        <div className="media-card-sub">{[originalLine(w), w.titleEn !== mainTitle(w) ? w.titleEn : null].filter(Boolean).join(" · ")}</div>
                      )}
                      <div className="media-card-entries">
                        {w.entries.map((e) => (
                          <span key={e.id} className={`media-entry-chip st-${e.status}`}>
                            {entryName(e)} · {STATUS_LABEL[e.status]}
                            {e.completedCount > 1 ? ` ×${e.completedCount}` : ""}
                          </span>
                        ))}
                      </div>
                      {w.books.length > 0 && (
                        <div className="media-card-books">
                          {w.books.filter((b) => b.isOriginal).map((b) => (
                            <span key={b.id}>
                              {b.bookType ? t("book.originalTyped", { type: BOOK_TYPE_LABEL[b.bookType] }) : t("book.original")} {bookCount(b)}
                            </span>
                          ))}
                          {w.books.some((b) => !b.isOriginal) && <span>{t("book.relatedCount", { count: w.books.filter((b) => !b.isOriginal).length })}</span>}
                        </div>
                      )}
                      <div className="media-card-meta">
                        {w.reviewCount > 0 && <span>{t("list.reviews", { count: w.reviewCount })}</span>}
                        {w.ownedCount > 0 && <span>{t("list.owned", { count: w.ownedCount })}</span>}
                        {w.tags.length > 0 && <span>#{w.tags.join(" #")}</span>}
                      </div>
                    </div>
                  </a>
                </li>
              ))}
            </ul>
          )}
          <InfoCredits
            providers={works.flatMap((w) => (w.infoBrief ? [w.infoBrief.provider] : []))}
            justWatch={view === "cards" && works.some((w) => w.infoBrief?.streaming)}
          />
        </>
      )}

      <UndoBar
        state={undo}
        onClose={() => setUndo(null)}
        onUndo={(entryId) => void quick(entryId, () => mediaApi.undo(entryId))}
      />
      {showAdd && (
        <MediaAdd
          categories={categories}
          onClose={() => setShowAdd(false)}
          onSaved={(w) => {
            setShowAdd(false);
            window.location.hash = `#media/${w.id}`;
          }}
        />
      )}
      <CategoryModal open={showCats} onClose={() => setShowCats(false)} categories={categories} onChanged={() => void load()} />
    </div>
  );
}
