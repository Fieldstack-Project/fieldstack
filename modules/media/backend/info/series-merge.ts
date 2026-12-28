import type { InfoProviderId } from '../../types/info.js';
import { compareTitles } from '../sort.js';
import type { SeriesItem, SeriesRelation, SeriesType } from '../../types/series.js';

// ── 여러 공급자에서 받은 시리즈 구성을 하나로 묶기 (순수 함수) ──────────────────
//
// 확실할 때만 묶는다:
//   1) Wikidata 가 같은 작품이라고 알려 준 번호 (same_as)
//   2) 공개일이 하루까지 같고, 종류가 맞고, 화수가 어긋나지 않고, 그런 짝이 양쪽에 하나뿐
//      (심야 방영은 공급자마다 날짜를 하루 다르게 적으므로, 화수를 둘 다 알고 같으면 하루 차이도 됨)
// 묶이지 않으면 둘 다 보인다. 다만 포스터가 없는 Wikidata 항목은, 같은 해의 같은 종류가 이미 있으면 뺀다.

export interface SeriesRow {
  id: string;
  provider: InfoProviderId;
  externalId: string;
  type: SeriesType;
  relation: SeriesRelation | null;
  title: string;
  titleLocal: string | null;
  originalTitle: string | null;
  releaseDate: string | null;
  episodes: number | null;
  posterRef: string | null;
  sameAs: string[];
}

export type MergedItem = Omit<SeriesItem, 'workId' | 'entryIds' | 'added'> & {
  /** 이 작품의 번호 전부 — 묶인 줄의 것과 Wikidata 가 알려 준 것 ('mal:5001'·'tmdb:movie:2001'·'wikidata:Q1') */
  keys: string[];
  /** 공급자마다의 제목 전부 */
  titles: string[];
  releaseDate: string | null;
};

const PRIORITY: InfoProviderId[] = ['tmdb', 'mal', 'wikidata'];

export const keyOf = (r: Pick<SeriesRow, 'provider' | 'externalId'>): string => `${r.provider}:${r.externalId}`;

function pageOf(r: SeriesRow): string {
  if (r.provider === 'mal') return `https://myanimelist.net/anime/${r.externalId}`;
  if (r.provider === 'wikidata') return `https://www.wikidata.org/wiki/${r.externalId}`;
  const [kind, id, season] = r.externalId.split(':');
  return kind === 'season' ? `https://www.themoviedb.org/tv/${id}/season/${season}` : `https://www.themoviedb.org/${kind}/${id}`;
}

const isMovie = (t: SeriesType): boolean => t === 'movie';
const sameKind = (a: SeriesRow, b: SeriesRow): boolean => a.type === 'other' || b.type === 'other' || isMovie(a.type) === isMovie(b.type);
const hangul = (s: string | null): string | null => (s && /[가-힣]/.test(s) ? s : null);

/** 며칠 차이인지 (하루까지 아는 날짜끼리만, 아니면 null) */
export function daysApart(a: string | null, b: string | null): number | null {
  return a?.length === 10 && b?.length === 10 ? Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000 : null;
}

function looksSame(a: SeriesRow, b: SeriesRow): boolean {
  const days = daysApart(a.releaseDate, b.releaseDate);
  if (a.provider === b.provider || days === null || !sameKind(a, b)) return false;
  if (a.episodes === null || b.episodes === null) return days === 0;
  return days <= 1 && a.episodes === b.episodes;
}

const SEASON_IN_TITLE = [/(\d{1,2})\s*기(?![가-힣\w])/, /第\s*(\d{1,2})\s*期/, /\b(\d{1,2})(?:st|nd|rd|th) season\b/i, /\bseason (\d{1,2})\b/i, /시즌\s*(\d{1,2})(?!\d)/];
const MAIN: (SeriesRelation | null)[] = [null, 'prequel', 'sequel', 'parent'];
const isMain = (i: Pick<MergedItem, 'type' | 'relation'>): boolean => (i.type === 'season' || i.type === 'tv' || i.type === 'ona') && MAIN.includes(i.relation);

/** 본편의 몇 번째 시즌인지: TMDB 의 시즌 번호, 없으면 제목에 적힌 번호(제목마다 같을 때만) */
function seasonOf(i: Pick<MergedItem, 'type' | 'relation' | 'keys' | 'titles'>): number | null {
  const told = i.keys.map((k) => /^tmdb:season:\d+:(\d+)$/.exec(k)?.[1]).find((x) => x !== undefined);
  if (told !== undefined) return Number(told) || null;
  if (!isMain(i)) return null;
  const found = new Set(i.titles.flatMap((x) => SEASON_IN_TITLE.map((re) => re.exec(x)?.[1]).find((n) => n !== undefined) ?? []).map(Number));
  return found.size === 1 ? [...found][0]! || null : null;
}

/** 받지 않은 공급자의 번호는 Wikidata 가 하나만 알려 줄 때만 */
function keysOf(list: SeriesRow[]): string[] {
  const own = list.map(keyOf);
  const told = [...new Set(list.flatMap((r) => r.sameAs))];
  const providerOf = (key: string) => key.split(':')[0];
  const extra = told.filter((k) => told.filter((x) => providerOf(x) === providerOf(k)).length === 1 && !own.some((x) => providerOf(x) === providerOf(k)));
  return [...own, ...extra];
}

/** root: 연결한 작품 자신의 번호 */
export function mergeSeries(rows: SeriesRow[], root: string, lang: string): MergedItem[] {
  const groups = rows.map((r) => [r]);
  const groupOf = (r: SeriesRow) => groups.find((g) => g.includes(r))!;
  const join = (a: SeriesRow, b: SeriesRow) => {
    const [x, y] = [groupOf(a), groupOf(b)];
    // 한 공급자의 서로 다른 작품은 절대 묶지 않는다
    if (x === y || x.some((p) => y.some((q) => p.provider === q.provider))) return;
    x.push(...y);
    groups.splice(groups.indexOf(y), 1);
  };
  const byKey = new Map(rows.map((r) => [keyOf(r), r]));
  for (const r of rows) for (const key of r.sameAs) if (byKey.has(key)) join(r, byKey.get(key)!);
  for (const a of rows) {
    const twins = rows.filter((b) => looksSame(a, b));
    for (const b of twins) {
      const only = (x: SeriesRow, y: SeriesRow) => rows.filter((z) => z.provider === y.provider && looksSame(x, z)).length === 1;
      if (only(a, b) && only(b, a)) join(a, b);
    }
  }
  const year = (r: SeriesRow) => r.releaseDate?.slice(0, 4) ?? null;
  const shown = groups.filter((g) => {
    const [only] = g;
    if (g.length > 1 || only!.provider !== 'wikidata' || keyOf(only!) === root) return true;
    // 같은 해의 극장판이라도 개봉일이 다르면 다른 작품
    const another = (r: SeriesRow) => isMovie(only!.type) && (daysApart(r.releaseDate, only!.releaseDate) ?? 0) > 31;
    return !rows.some((r) => r.provider !== 'wikidata' && sameKind(r, only!) && !another(r) && (year(only!) === null || year(r) === year(only!)));
  });

  const list = shown
    .map((g) => {
      const list = [...g].sort((a, b) => PRIORITY.indexOf(a.provider) - PRIORITY.indexOf(b.provider));
      const first = <T>(pick: (r: SeriesRow) => T | null): T | null => list.map(pick).find((x) => x !== null) ?? null;
      const main = list[0]!;
      const title = (lang === 'ko' ? first((r) => hangul(r.title) ?? hangul(r.titleLocal)) : null) ?? main.title;
      const originalTitle = first((r) => (r.originalTitle !== title ? r.originalTitle : null)) ?? first((r) => (r.provider === 'mal' && r.title !== title ? r.title : null));
      const withPoster = list.find((r) => r.posterRef !== null);
      const base = {
        type: first((r) => (r.type === 'other' ? null : r.type)) ?? ('other' as const),
        relation: first((r) => r.relation),
        keys: keysOf(list),
        titles: [...new Set(list.flatMap((r) => [r.title, r.titleLocal, r.originalTitle]).filter((x) => x !== null))],
      };
      return {
        date: first((r) => r.releaseDate),
        // TMDB 의 "스페셜"(시즌 0)은 날짜가 뒤섞여 있어 맨 뒤로
        last: main.provider === 'tmdb' && main.type === 'special',
        item: {
          id: (withPoster ?? main).id,
          ...base,
          seasonNumber: seasonOf(base),
          releaseDate: first((r) => r.releaseDate),
          current: list.some((r) => keyOf(r) === root),
          title,
          originalTitle,
          year: first((r) => (year(r) ? Number(year(r)) : null)),
          episodes: first((r) => r.episodes),
          posterVersion: withPoster?.posterRef?.slice(-12) ?? null,
          links: list.map((r) => ({ provider: r.provider, url: pageOf(r) })),
        },
      };
    })
    .sort((a, b) => Number(a.last) - Number(b.last) || (a.date ?? '9999').localeCompare(b.date ?? '9999') || compareTitles(a.item.title, b.item.title))
    .map((x) => x.item);
  // 번호가 없는 첫 본편은 1기 (이미 공개 순서대로)
  const main = list.filter(isMain);
  if (main[0] && main[0].seasonNumber === null && main[0].releaseDate !== null && !main.some((i) => i.seasonNumber === 1)) main[0].seasonNumber = 1;
  return list;
}
