import { apiCall, apiFetch } from "../../../apps/web/src/lib/apiFetch";

import type {
  EntryType,
  LinkType,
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
} from "../types/index";

export type {
  EntryType,
  LinkType,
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

const BASE = "/api/media";

// ── 화면 이름 ──────────────────────────────────────────────────────

export const STATUS_LABEL: Record<WatchStatus, string> = {
  planned: "예정",
  watching: "시청 중",
  completed: "완료",
  on_hold: "보류",
  waiting_sequel: "후속작 대기",
};
export const STATUS_ORDER: WatchStatus[] = ["watching", "planned", "on_hold", "waiting_sequel", "completed"];

export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  watching: "보는 중",
  completed: "완료",
  on_hold: "보류",
  stopped: "그만 봄",
};

export const ENTRY_TYPE_LABEL: Record<EntryType, string> = {
  season: "시즌",
  part: "파트",
  ova: "OVA",
  oad: "OAD",
  movie: "극장판·영화",
  special: "스페셜",
  other: "기타",
};

export const KIND_LABEL: Record<WorkKind, string> = { series: "시리즈", movie: "영화" };

export const OWNED_TYPE_LABEL: Record<OwnedType, string> = {
  episodes: "에피소드 구매",
  paper_book: "종이책",
  ebook: "전자책",
  goods: "굿즈",
  disc: "디스크(BD·DVD)",
  other: "기타",
};

export const LINK_TYPE_LABEL: Record<LinkType, string> = {
  ott: "OTT",
  original: "원작",
  wiki: "위키",
  official: "공식",
  other: "기타",
};

/** 대표 제목 (한 → 일 → 영) */
export function mainTitle(w: { titleKo: string | null; titleJa: string | null; titleEn: string | null }): string {
  return w.titleKo ?? w.titleJa ?? w.titleEn ?? "(제목 없음)";
}

/** 항목 이름 (예: '2기', 'OVA · 후회 없는 선택') */
export function entryName(e: { label: string | null; title: string | null; entryType: EntryType; seqNumber: number | null }): string {
  const base = e.label ?? (e.seqNumber != null ? `${ENTRY_TYPE_LABEL[e.entryType]} ${e.seqNumber}` : ENTRY_TYPE_LABEL[e.entryType]);
  return e.title ? `${base} · ${e.title}` : base;
}

/** 진행 표시 (예: '3 / 12화', '3화', '12화 완료') */
export function progressText(e: MediaEntry): string {
  const run = e.runs[e.runs.length - 1];
  if (!run) return e.totalEpisodes != null ? `전 ${e.totalEpisodes}화` : "";
  const ep = run.lastEpisode;
  const total = e.totalEpisodes;
  if (ep == null) return total != null ? `? / ${total}화` : "화수 미상";
  return total != null ? `${ep} / ${total}화` : `${ep}화`;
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
  if (!res.ok || !json.success) throw new Error(json.error ?? `요청 실패 (${res.status})`);
  return json.data as T;
}

export interface WorkListQuery {
  q?: string;
  status?: WatchStatus;
  kind?: WorkKind;
  category?: string;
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

  addLink: (workId: string, body: unknown) => send<MediaLink>("POST", `/works/${workId}/links`, body),
  updateLink: (id: string, body: unknown) => send<MediaLink>("PUT", `/links/${id}`, body),
  deleteLink: (id: string) => send<void>("DELETE", `/links/${id}`),

  listCategories: () => send<MediaCategory[]>("GET", "/categories"),
  createCategory: (body: unknown) => send<MediaCategory>("POST", "/categories", body),
  updateCategory: (id: string, body: unknown) => send<MediaCategory>("PUT", `/categories/${id}`, body),
  deleteCategory: (id: string) => send<void>("DELETE", `/categories/${id}`),

  async uploadPoster(workId: string, file: File): Promise<void> {
    const res = await apiFetch(`${BASE}/works/${workId}/poster`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(file.name) },
      body: file,
    });
    const json = (await res.json()) as { success: boolean; error?: string };
    if (!res.ok || !json.success) throw new Error(json.error ?? "포스터를 올리지 못했습니다.");
  },
  deletePoster: (workId: string) => send<void>("DELETE", `/works/${workId}/poster`),
  /** 포스터는 로그인 토큰이 필요해 <img src>로 바로 못 씀 → 받아서 blob 주소로 */
  async posterUrl(workId: string): Promise<string | null> {
    const res = await apiFetch(`${BASE}/works/${workId}/poster`);
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  },
};
