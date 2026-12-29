import type { EntryType, MediaEntry } from './index.js';
import type { InfoKind, InfoProblem, InfoProviderId } from './info.js';

// ── 시리즈 구성 (밖에서 받아 보여 주는 것)과 시청 기록 잇기 — 백엔드·화면이 함께 씀 ─────────

/** 시즌(TMDB) · TV · 극장판 · OVA · ONA · 스페셜 · 모름 */
export const SERIES_TYPES = ['season', 'tv', 'movie', 'ova', 'ona', 'special', 'other'] as const;
export type SeriesType = (typeof SERIES_TYPES)[number];

/** 연결한 작품에서 본 관계. parent: 본편, summary: 총집편, alternative: 다른 버전 */
export const SERIES_RELATIONS = ['prequel', 'sequel', 'parent', 'side_story', 'spin_off', 'summary', 'alternative'] as const;
export type SeriesRelation = (typeof SERIES_RELATIONS)[number];

export interface SeriesItem {
  id: string;
  type: SeriesType;
  /** 모르면 null */
  relation: SeriesRelation | null;
  /** 연결한 작품 자신 */
  current: boolean;
  title: string;
  /** 제목과 다른 원제 */
  originalTitle: string | null;
  year: number | null;
  episodes: number | null;
  /** 본편의 몇 번째 시즌인지 (모르거나 본편 시즌이 아니면 null) */
  seasonNumber: number | null;
  /** 받은 포스터가 있으면 바뀔 때 달라지는 값 (GET /works/:id/series/:itemId/poster) */
  posterVersion: string | null;
  /** 공급자 페이지 (같은 작품으로 묶인 만큼) */
  links: { provider: InfoProviderId; url: string }[];
  /** 내가 따로 기록한 같은 작품 (확실할 때만) */
  workId: string | null;
  /** 이 작품과 짝인 내 시청 항목 (보통 하나, 분할 방영을 나눠 적었으면 여럿) */
  entryIds: string[];
  /** 저절로 찾은 것이 아니라 내가 더한 작품 */
  added: boolean;
}

export interface WorkSeries {
  /** 받은 때 (공급자 중 가장 오래된 것), 한 번도 받지 않았으면 null */
  fetchedAt: string | null;
  items: SeriesItem[];
  /** 이미 들어 있는 작품의 번호 전부 (seriesKeyOf) — 연결한 작품 자신과 한 카드로 묶인 다른 공급자의 번호까지 */
  keys: string[];
  /** 보이는 자료의 출처 */
  providers: InfoProviderId[];
  /** 방금 받을 때 답하지 못한 공급자 */
  problems: InfoProblem[];
}

/** 공급자의 작품 하나를 가리키는 번호 — TMDB 는 시리즈와 영화의 번호가 따로라 종류까지 */
export const seriesKeyOf = (c: { provider: InfoProviderId; kind: InfoKind; externalId: string }): string =>
  c.provider === 'tmdb' ? `tmdb:${c.kind}:${c.externalId}` : `${c.provider}:${c.externalId}`;

/** 시리즈 구성에 직접 더할 수 있는 작품 수 (작품마다 다시 받을 때 요청이 하나씩 든다) */
export const MAX_ADDED = 20;

// ── 시청 기록 ─────────────────────────────────────────────────────────

/** 전체 회차 — 사용자가 적은 값이 먼저, 없으면 짝인 작품의 것 */
export const totalOf = (e: Pick<MediaEntry, 'totalEpisodes' | 'series'>): number | null => e.totalEpisodes ?? e.series?.episodes ?? null;

/** 화수 대신 봤음/안 봄으로 보이는 항목 (사용자가 화수를 적은 극장판은 화수로) */
export const isMovieEntry = (e: Pick<MediaEntry, 'entryType' | 'totalEpisodes'>): boolean => e.entryType === 'movie' && (e.totalEpisodes ?? 1) <= 1;

/** 한 번이라도 다 봤는지 */
export const isWatched = (e: Pick<MediaEntry, 'status' | 'completedCount'>): boolean => e.completedCount > 0 || e.status === 'completed' || e.status === 'waiting_sequel';

const lastOf = (e: Pick<MediaEntry, 'runs'>): number => e.runs[e.runs.length - 1]?.lastEpisode ?? 0;

/** 이 회차에서 건너뛴 앞부분의 화수 (시작 화수가 25면 24) */
export const skippedIn = (run: { startEpisode: number | null } | undefined): number => Math.max(0, (run?.startEpisode ?? 1) - 1);

/**
 * 항목에서 본 화수와 건너뛴 화수 — 건너뛴 앞부분은 본 것으로 세지 않는다.
 * 다 본 적이 있으면 끝낸 회차 가운데 가장 적게 건너뛴 것으로 (다시 볼 때 처음부터 다 봤으면 건너뜀 없음).
 */
export function episodesOf(e: MediaEntry): { watched: number; skipped: number } {
  const seen = isWatched(e);
  const ended = seen ? e.runs.filter((r) => r.status === 'completed') : [];
  const skipped = isMovieEntry(e) ? 0 : ended.length > 0 ? Math.min(...ended.map(skippedIn)) : skippedIn(e.runs[e.runs.length - 1]);
  return { watched: Math.max(0, (seen ? (totalOf(e) ?? lastOf(e)) : lastOf(e)) - skipped), skipped };
}

/** 받은 전체 회차까지 다 봤는데 아직 완료가 아님 — 완료로 바꿀지 물어본다 (저절로 바꾸지 않음) */
export function reachedEnd(e: Pick<MediaEntry, 'entryType' | 'totalEpisodes' | 'series' | 'runs'>): boolean {
  const run = e.runs[e.runs.length - 1];
  const episodes = e.series?.episodes ?? null;
  return !isMovieEntry(e) && e.totalEpisodes === null && episodes !== null && episodes > 0 && (run?.status === 'watching' || run?.status === 'on_hold') && lastOf(e) >= episodes;
}

/** "기록 추가"로 만들 항목 (이름은 화면이 지금 언어로 붙인다) */
export function entryFor(item: Pick<SeriesItem, 'type' | 'seasonNumber' | 'title'>): { entryType: EntryType; seqNumber: number | null; title: string | null } {
  if (item.seasonNumber !== null) return { entryType: 'season', seqNumber: item.seasonNumber, title: null };
  const types: Record<SeriesType, EntryType> = { season: 'season', tv: 'season', movie: 'movie', ova: 'ova', ona: 'other', special: 'special', other: 'other' };
  return { entryType: types[item.type], seqNumber: null, title: item.title.slice(0, 300) };
}

export interface SeriesProgress {
  seasons: { total: number; done: number };
  /** total 이 null 이면 회차를 모르는 시즌이 있음. skipped: 시작 화수로 건너뛴 화수 (watched 에 들지 않음) */
  episodes: { total: number | null; watched: number; skipped: number };
  movies: { total: number; done: number };
}

const MAIN_RELATIONS: (SeriesRelation | null)[] = [null, 'prequel', 'sequel', 'parent'];

/**
 * 작품 전체 진행. 시즌은 TMDB 시즌 목록이 있으면 그것만 센다 — 같은 시즌을 MyAnimeList 가 둘로 나눈 카드를 두 번 세지 않게.
 * 아직 나오지 않은 것(회차를 모르고 기록도 없는 시즌, 내년 이후의 극장판)은 빼고, 짝인 기록이 하나도 없으면 null.
 */
export function seriesProgress(items: SeriesItem[], entries: MediaEntry[], thisYear: number): SeriesProgress | null {
  const mine = (item: SeriesItem): MediaEntry[] => entries.filter((e) => item.entryIds.includes(e.id));
  if (!items.some((i) => mine(i).length > 0)) return null;
  const done = (item: SeriesItem): boolean => mine(item).length > 0 && mine(item).every(isWatched);
  const seasonList = items.filter((i) => i.type === 'season');
  const main = (seasonList.length > 0 ? seasonList : items.filter((i) => (i.type === 'tv' || i.type === 'ona') && MAIN_RELATIONS.includes(i.relation))).filter(
    (i) => i.episodes !== null || mine(i).length > 0,
  );
  const movies = items.filter((i) => i.type === 'movie' && (i.year === null || i.year <= thisYear || mine(i).length > 0));
  const count = (item: SeriesItem): { watched: number; skipped: number } => {
    const each = mine(item).map(episodesOf);
    const skipped = each.reduce((n, x) => n + x.skipped, 0);
    const watched = each.reduce((n, x) => n + x.watched, 0);
    if (item.episodes === null) return { watched, skipped };
    const skip = Math.min(skipped, item.episodes);
    return { watched: done(item) ? item.episodes - skip : Math.min(watched, item.episodes - skip), skipped: skip };
  };
  const counts = main.map(count);
  return {
    seasons: { total: main.length, done: main.filter(done).length },
    episodes: { total: main.every((i) => i.episodes !== null) ? main.reduce((n, i) => n + i.episodes!, 0) : null, watched: counts.reduce((n, c) => n + c.watched, 0), skipped: counts.reduce((n, c) => n + c.skipped, 0) },
    movies: { total: movies.length, done: movies.filter(done).length },
  };
}
