import { apiCall, apiFetch } from "../../../apps/web/src/lib/apiFetch";
import { translatedLabels } from "../../../apps/web/src/i18n/moduleT";
import { t } from "./i18n";

import type {
  BookOwnership,
  BookSort,
  BookType,
  EntryType,
  LinkType,
  MediaBook,
  MediaCategory,
  MediaEntry,
  MediaLink,
  MediaReview,
  MediaWorkDetail,
  MediaWorkSummary,
  OwnedItem,
  OwnedType,
  ProgressResult,
  RunStatus,
  WatchStatus,
  WorkKind,
  WorkSort,
} from "../types/index";

export type {
  BookOwnership,
  BookType,
  EntryType,
  LinkType,
  MediaBook,
  MediaCategory,
  MediaEntry,
  MediaLink,
  MediaReview,
  MediaWorkDetail,
  MediaWorkSummary,
  OwnedItem,
  OwnedType,
  ProgressResult,
  RunStatus,
  WatchStatus,
  WorkKind,
};
export type { WatchRun } from "../types/index";

import { isMovieEntry, isWatched, skippedIn, totalOf } from "../types/series";

const BASE = "/api/media";

// ── 화면 이름 ──────────────────────────────────────────────────────

export const STATUS_LABEL: Record<WatchStatus, string> = translatedLabels(t, "status", ["planned", "watching", "completed", "on_hold", "waiting_sequel"]);
export const STATUS_ORDER: WatchStatus[] = ["watching", "planned", "on_hold", "waiting_sequel", "completed"];

export const RUN_STATUS_LABEL: Record<RunStatus, string> = translatedLabels(t, "runStatus", ["watching", "completed", "on_hold", "stopped"]);

export const ENTRY_TYPE_LABEL: Record<EntryType, string> = translatedLabels(t, "entryType", ["season", "part", "ova", "oad", "movie", "special", "other"]);

export const KIND_LABEL: Record<WorkKind, string> = translatedLabels(t, "kind", ["series", "movie"]);

export const OWNED_TYPE_LABEL: Record<OwnedType, string> = translatedLabels(t, "ownedType", ["episodes", "paper_book", "ebook", "goods", "disc", "other"]);

export const LINK_TYPE_LABEL: Record<LinkType, string> = translatedLabels(t, "linkType", ["ott", "original", "wiki", "official", "other"]);

export const BOOK_TYPE_LABEL: Record<BookType, string> = translatedLabels(t, "bookType", ["manga", "light_novel", "novel", "webtoon", "other"]);

export const OWNERSHIP_LABEL: Record<BookOwnership, string> = translatedLabels(t, "ownership", ["owned", "planned", "none"]);

/** 보유 권수 (예: '3/12권', '3권 보유', '보유 · 전 12권', '0/12권 · 구매 예정') */
export function bookCount(b: Pick<MediaBook, "ownership" | "ownedVolumes" | "totalVolumes">): string {
  const total = b.totalVolumes;
  if (b.ownership === "owned") {
    if (b.ownedVolumes === null) return total !== null ? t("book.ownedOf", { total }) : t("book.owned");
    return total !== null ? t("book.of", { owned: b.ownedVolumes, total }) : t("book.ownedCount", { count: b.ownedVolumes });
  }
  const of = total !== null ? t("book.of", { owned: 0, total }) : null;
  if (b.ownership === "planned") return [of, t("ownership.planned")].filter(Boolean).join(" · ");
  return of ?? t("ownership.none");
}

/** '원작 만화' · '관련 도서' (종류를 알면 종류까지) */
export function bookRole(b: Pick<MediaBook, "isOriginal" | "bookType">): string {
  const role = b.isOriginal ? t("book.original") : t("book.related");
  return b.bookType ? `${role} · ${BOOK_TYPE_LABEL[b.bookType]}` : role;
}

/** 대표 제목 (한 → 일 → 영) */
export function mainTitle(w: { titleKo: string | null; titleJa: string | null; titleEn: string | null }): string {
  return w.titleKo ?? w.titleJa ?? w.titleEn ?? t("untitled");
}

/** 대표 제목 밑의 원제와 연도 — 사용자가 적은 일본어 제목이 먼저, 없으면 받은 정보의 원제 */
export function originalLine(w: MediaWorkSummary): string {
  const original = w.titleJa ?? w.infoBrief?.originalTitle ?? null;
  return [original !== mainTitle(w) ? original : null, w.infoBrief?.year].filter(Boolean).join(" · ");
}

/** 항목 이름 (예: '2기', 'OVA · 후회 없는 선택') */
export function entryName(e: { label: string | null; title: string | null; entryType: EntryType; seqNumber: number | null }): string {
  const base = e.label ?? (e.seqNumber != null ? t("entryNumbered", { type: ENTRY_TYPE_LABEL[e.entryType], n: e.seqNumber }) : ENTRY_TYPE_LABEL[e.entryType]);
  return e.title ? `${base} · ${e.title}` : base;
}

/** '25~30' (한 화뿐이면 '25') */
const rangeOf = (start: number, ep: number): string => (ep > start ? `${start}~${ep}` : String(ep));

/** 회차 하나의 화수 (예: '12화', '25~30화', '25화부터') */
export function runText(r: { startEpisode: number | null; lastEpisode: number | null }): string {
  if (r.startEpisode !== null) return r.lastEpisode ? t("progress.ep", { ep: rangeOf(r.startEpisode, r.lastEpisode) }) : t("progress.from", { start: r.startEpisode });
  return r.lastEpisode !== null ? t("progress.ep", { ep: r.lastEpisode }) : t("progress.unknown");
}

/** 건너뛴 앞부분 (예: '1~24화 건너뜀') — 진행 표시 옆에 흐리게. 없으면 null */
export function skippedText(run: { startEpisode: number | null } | null | undefined): string | null {
  const skipped = skippedIn(run ?? undefined);
  return skipped === 0 ? null : t("progress.skipped", { range: rangeOf(1, skipped) });
}

/** 진행 표시 (예: '3 / 12화', '25~30 / 50화', '3화', '12화 완료'). 전체 회차를 적지 않았으면 짝인 시리즈 구성의 것으로, 극장판은 봤음/안 봄 */
export function progressText(e: MediaEntry): string {
  const run = e.runs[e.runs.length - 1];
  if (isMovieEntry(e)) return isWatched(e) ? t("progress.seen") : run ? STATUS_LABEL[e.status] : t("progress.notSeen");
  const total = totalOf(e);
  if (!run) return total != null ? t("progress.total", { total }) : "";
  // 화수를 적지 않고 완료한 것도 전체 회차를 알면 다 본 것으로
  const ep = run.status === "completed" && e.series?.episodes != null ? (run.lastEpisode || total) : run.lastEpisode;
  if (run.startEpisode !== null) {
    if (!ep) return [t("progress.from", { start: run.startEpisode }), total != null ? t("progress.total", { total }) : null].filter(Boolean).join(" · ");
    const range = rangeOf(run.startEpisode, ep);
    return total != null ? t("progress.of", { ep: range, total }) : t("progress.ep", { ep: range });
  }
  if (ep == null) return total != null ? t("progress.unknownOf", { total }) : t("progress.unknown");
  return total != null ? t("progress.of", { ep, total }) : t("progress.ep", { ep });
}

/** 시리즈 구성 카드의 내 상태 (예: '완료', '보는 중 5/13', '아직 안 봄') */
export function recordText(e: MediaEntry): string {
  if (isMovieEntry(e)) return progressText(e);
  if (e.status === "completed") return STATUS_LABEL.completed;
  const run = e.runs[e.runs.length - 1];
  if (e.status === "planned") return t(isWatched(e) ? "status.completed" : "detail.notWatched");
  if (e.status === "waiting_sequel") return STATUS_LABEL.waiting_sequel;
  const total = totalOf(e);
  if (run && run.startEpisode !== null) return [e.status === "watching" ? t("series.watching") : STATUS_LABEL[e.status], runText(run)].join(" ");
  const at = run?.lastEpisode != null ? (total != null ? `${run.lastEpisode}/${total}` : t("progress.ep", { ep: run.lastEpisode })) : null;
  return [e.status === "watching" ? t("series.watching") : STATUS_LABEL[e.status], at].filter(Boolean).join(" ");
}

// ── 호출 ──────────────────────────────────────────────────────────

/** 실패하면 서버의 문장으로 오류 */
async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(BASE + path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = (text ? JSON.parse(text) : { success: res.ok }) as { success: boolean; data?: T; error?: string };
  if (!res.ok || !json.success) throw new Error(json.error ?? t("requestFailed", { status: res.status }));
  return json.data as T;
}

export interface WorkListQuery {
  q?: string;
  status?: WatchStatus;
  kind?: WorkKind;
  category?: string;
  sort?: WorkSort;
}

/** 서버의 한도(backend/file-store.ts IMAGE_MAX_BYTES)와 같게 */
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** 너무 큰 그림이면 보내기 전에 알린다 */
export function checkImage(file: File): void {
  if (file.size > IMAGE_MAX_BYTES) throw new Error(t("imageTooLarge"));
}

/** 그림 올리기 (포스터·도서 표지) */
async function uploadImage(path: string, file: File, failed: string): Promise<void> {
  checkImage(file);
  const res = await apiFetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(file.name) },
    body: file,
  });
  const json = (await res.json()) as { success: boolean; error?: string };
  if (!res.ok || !json.success) throw new Error(json.error ?? failed);
}

/** 그림은 로그인 토큰이 필요해 <img src>로 바로 못 씀 → 받아서 blob 주소로 */
async function imageUrl(path: string): Promise<string | null> {
  const res = await apiFetch(`${BASE}${path}`);
  return res.ok ? URL.createObjectURL(await res.blob()) : null;
}

export const mediaApi = {
  listWorks(query: WorkListQuery = {}): Promise<MediaWorkSummary[]> {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v) p.set(k, String(v));
    const qs = p.toString();
    return apiCall<MediaWorkSummary[]>(`${BASE}/works${qs ? `?${qs}` : ""}`);
  },
  getWork: (id: string) => send<MediaWorkDetail>("GET", `/works/${id}`),
  createWork: (body: unknown) => send<MediaWorkDetail>("POST", "/works", body),
  updateWork: (id: string, body: unknown) => send<MediaWorkDetail>("PUT", `/works/${id}`, body),
  deleteWork: (id: string) => send<void>("DELETE", `/works/${id}`),

  addEntry: (workId: string, body: unknown) => send<MediaEntry>("POST", `/works/${workId}/entries`, body),
  updateEntry: (id: string, body: unknown) => send<MediaEntry>("PUT", `/entries/${id}`, body),
  deleteEntry: (id: string) => send<void>("DELETE", `/entries/${id}`),

  next: (entryId: string) => send<ProgressResult>("POST", `/entries/${entryId}/next`, {}),
  /** 새 회차를 startEpisode 화부터 시작 */
  startFrom: (entryId: string, startEpisode: number | null) => send<ProgressResult>("POST", `/entries/${entryId}/status`, { status: "watching", startEpisode }),
  setStatus: (entryId: string, status: WatchStatus, date?: string | null) =>
    send<ProgressResult>("POST", `/entries/${entryId}/status`, date === undefined ? { status } : { status, date }),
  rewatch: (entryId: string) => send<ProgressResult>("POST", `/entries/${entryId}/rewatch`, {}),
  undo: (entryId: string) => send<ProgressResult>("POST", `/entries/${entryId}/undo`),

  addRun: (entryId: string, body: unknown) => send<MediaEntry>("POST", `/entries/${entryId}/runs`, body),
  updateRun: (id: string, body: unknown) => send<MediaEntry>("PUT", `/runs/${id}`, body),
  deleteRun: (id: string) => send<MediaEntry>("DELETE", `/runs/${id}`),

  addReview: (workId: string, body: unknown) => send<MediaReview>("POST", `/works/${workId}/reviews`, body),
  updateReview: (id: string, body: unknown) => send<MediaReview>("PUT", `/reviews/${id}`, body),
  deleteReview: (id: string) => send<void>("DELETE", `/reviews/${id}`),

  addOwned: (workId: string, body: unknown) => send<OwnedItem>("POST", `/works/${workId}/owned`, body),
  updateOwned: (id: string, body: unknown) => send<OwnedItem>("PUT", `/owned/${id}`, body),
  deleteOwned: (id: string) => send<void>("DELETE", `/owned/${id}`),

  listBooks: (sort: BookSort, q?: string) => send<MediaBook[]>("GET", `/books?${new URLSearchParams({ sort, ...(q ? { q } : {}) })}`),
  addBook: (body: unknown) => send<MediaBook>("POST", "/books", body),
  updateBook: (id: string, body: unknown) => send<MediaBook>("PUT", `/books/${id}`, body),
  deleteBook: (id: string) => send<void>("DELETE", `/books/${id}`),

  addLink: (workId: string, body: unknown) => send<MediaLink>("POST", `/works/${workId}/links`, body),
  updateLink: (id: string, body: unknown) => send<MediaLink>("PUT", `/links/${id}`, body),
  deleteLink: (id: string) => send<void>("DELETE", `/links/${id}`),

  listCategories: () => send<MediaCategory[]>("GET", "/categories"),
  createCategory: (body: unknown) => send<MediaCategory>("POST", "/categories", body),
  updateCategory: (id: string, body: unknown) => send<MediaCategory>("PUT", `/categories/${id}`, body),
  deleteCategory: (id: string) => send<void>("DELETE", `/categories/${id}`),

  uploadPoster: (workId: string, file: File) => uploadImage(`/works/${workId}/poster`, file, t("posterUploadFailed")),
  deletePoster: (workId: string) => send<void>("DELETE", `/works/${workId}/poster`),
  posterUrl: (workId: string) => imageUrl(`/works/${workId}/poster`),

  uploadCover: (bookId: string, file: File) => uploadImage(`/books/${bookId}/cover`, file, t("book.coverUploadFailed")),
  deleteCover: (bookId: string) => send<MediaBook>("DELETE", `/books/${bookId}/cover`),
  coverUrl: (bookId: string) => imageUrl(`/books/${bookId}/cover`),
};
