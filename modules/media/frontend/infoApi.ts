import { apiFetch } from "../../../apps/web/src/lib/apiFetch";
import { t } from "./i18n";

import type { AddSearchResult, InfoCandidate, InfoKind, InfoLang, InfoProviderId, InfoSearchResult, InfoStates, InfoSuggestion, WorkInfo } from "../types/info";

import type { BookOriginCandidate } from "../types/index";
import type { WorkSeries } from "../types/series";

const BASE = "/api/media";

/** 서버의 code 를 지금 언어의 문장으로 (모르는 code 면 서버 문장) */
export function infoErrorText(code: string | undefined, fallback: string): string {
  return code ? t(`info.error.${code}`, { defaultValue: fallback }) : fallback;
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(BASE + path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({ success: false }))) as { success: boolean; data?: T; code?: string; error?: string };
  if (!res.ok || !json.success) throw new Error(infoErrorText(json.code, json.error ?? t("requestFailed", { status: res.status })));
  return json.data as T;
}

/** 연결할 후보 */
export type InfoPick = Pick<InfoCandidate, "provider" | "kind" | "externalId">;

export const infoApi = {
  states: () => send<InfoStates>("GET", "/info/status"),
  search: (query: string, kind: InfoKind, lang: InfoLang) => send<InfoSearchResult>("POST", "/info/search", { query, kinds: [kind], lang }),
  /** 작품 더하기 — 적는 동안 찾기. force: 내 별칭과 같은 검색어여도 밖에서 찾는다 */
  searchNew: (query: string, lang: InfoLang, force: boolean) => send<AddSearchResult>("POST", "/info/search-new", { query, lang, force }),
  /** 고른 후보의 전체 화수 — 방영이 끝난 것만, 아니면 null */
  finalEpisodes: async (c: InfoPick, lang: InfoLang): Promise<number | null> =>
    (await send<{ episodes: number | null }>("POST", "/info/final-episodes", { provider: c.provider, kind: c.kind, externalId: c.externalId, lang })).episodes,
  /** 고른 MyAnimeList 후보의 한국어 제목 (TMDB → Wikidata), 없으면 null */
  koreanTitle: (c: InfoPick, lang: InfoLang) =>
    send<Pick<InfoCandidate, "titleLocal" | "titleLocalFrom">>("POST", "/info/korean-title", { provider: c.provider, kind: c.kind, externalId: c.externalId, lang }),
  suggest: (workIds: string[], lang: InfoLang) => send<InfoSuggestion[]>("POST", "/info/suggest", { workIds, lang }),
  link: (workId: string, c: InfoPick, lang: InfoLang) =>
    send<WorkInfo>("PUT", `/works/${workId}/info`, { provider: c.provider, kind: c.kind, externalId: c.externalId, lang }),
  refresh: (workId: string) => send<WorkInfo>("POST", `/works/${workId}/info/refresh`),
  unlink: (workId: string) => send<void>("DELETE", `/works/${workId}/info`),
  series: (workId: string) => send<WorkSeries>("GET", `/works/${workId}/series`),
  fetchSeries: (workId: string) => send<WorkSeries>("POST", `/works/${workId}/series`),
  /** 저절로 찾지 못한 작품을 시리즈 구성에 더하고 빼기 */
  addSeriesItem: (workId: string, c: InfoPick) =>
    send<WorkSeries>("POST", `/works/${workId}/series/added`, { provider: c.provider, kind: c.kind, externalId: c.externalId }),
  removeSeriesItem: (workId: string, itemId: string) => send<WorkSeries>("DELETE", `/works/${workId}/series/added/${itemId}`),
  /** 시청 항목을 시리즈 구성의 카드와 잇는다 (itemId 가 null 이면 푼다) */
  pairEntry: (workId: string, entryId: string, itemId: string | null) => send<WorkSeries>("PUT", `/works/${workId}/series/pair`, { entryId, itemId }),
  async seriesPosterUrl(workId: string, itemId: string): Promise<string | null> {
    const res = await apiFetch(`${BASE}/works/${workId}/series/${itemId}/poster`);
    return res.ok ? URL.createObjectURL(await res.blob()) : null;
  },
  /** 이 애니의 원작 후보 (Wikidata) */
  origins: (workId: string) => send<BookOriginCandidate[]>("GET", `/works/${workId}/origins`),
  watchRegions: () => send<{ regions: string[] }>("GET", "/info/watch-regions"),
  setWatchRegions: (regions: string[]) => send<{ regions: string[] }>("PUT", "/info/watch-regions", { regions }),
  /** 후보의 작은 포스터 (서버를 거쳐 받음) */
  async thumbUrl(provider: InfoProviderId, poster: string): Promise<string | null> {
    const res = await apiFetch(`${BASE}/info/thumb?${new URLSearchParams({ provider, poster })}`);
    return res.ok ? URL.createObjectURL(await res.blob()) : null;
  },
  /** 볼 수 있는 곳의 서비스 로고 (서버에 받아 둔 것) */
  async logoUrl(id: number): Promise<string | null> {
    const res = await apiFetch(`${BASE}/info/logo/${id}`);
    return res.ok ? URL.createObjectURL(await res.blob()) : null;
  },
};
