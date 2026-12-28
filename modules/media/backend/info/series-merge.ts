import type { InfoProviderId } from '../../types/info.js';
import { compareTitles } from '../sort.js';
import type { SeriesItem, SeriesRelation, SeriesType } from '../../types/series.js';

// ── 여러 공급자에서 받은 시리즈 구성을 하나로 묶기 (순수 함수) ──────────────────
//
// 확실할 때만 묶는다:
//   1) Wikidata 가 같은 작품이라고 알려 준 번호 (same_as)
//   2) 공개일이 하루까지 같고, 종류가 맞고, 화수가 어긋나지 않고, 그런 짝이 양쪽에 하나뿐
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

export type MergedItem = Omit<SeriesItem, 'workId'> & {
  /** 이 작품의 번호 전부 — 묶인 줄의 것과 Wikidata 가 알려 준 것 ('mal:5001'·'tmdb:movie:2001'·'wikidata:Q1') */
  keys: string[];
};

const PRIORITY: InfoProviderId[] = ['tmdb', 'mal', 'wikidata'];

export const keyOf = (r: Pick<SeriesRow, 'provider' | 'externalId'>): string => `${r.provider}:${r.externalId}`;

function pageOf(r: SeriesRow): string {
  if (r.provider === 'mal') return `https://myanimelist.net/anime/${r.externalId}`;
  if (r.provider === 'wikidata') return `https://www.wikidata.org/wiki/${r.externalId}`;
  const [kind, id, season] = r.externalId.split(':');
  return kind === 'season' ? `https://www.themoviedb.org/tv/${id}/season/${season}` : `https://www.themoviedb.org/movie/${id}`;
}

const isMovie = (t: SeriesType): boolean => t === 'movie';
const sameKind = (a: SeriesRow, b: SeriesRow): boolean => a.type === 'other' || b.type === 'other' || isMovie(a.type) === isMovie(b.type);
const hangul = (s: string | null): string | null => (s && /[가-힣]/.test(s) ? s : null);

function looksSame(a: SeriesRow, b: SeriesRow): boolean {
  return (
    a.provider !== b.provider &&
    a.releaseDate?.length === 10 &&
    a.releaseDate === b.releaseDate &&
    sameKind(a, b) &&
    (a.episodes === null || b.episodes === null || a.episodes === b.episodes)
  );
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
    return !rows.some((r) => r.provider !== 'wikidata' && sameKind(r, only!) && (year(only!) === null || year(r) === year(only!)));
  });

  return shown
    .map((g) => {
      const list = [...g].sort((a, b) => PRIORITY.indexOf(a.provider) - PRIORITY.indexOf(b.provider));
      const first = <T>(pick: (r: SeriesRow) => T | null): T | null => list.map(pick).find((x) => x !== null) ?? null;
      const main = list[0]!;
      const title = (lang === 'ko' ? first((r) => hangul(r.title) ?? hangul(r.titleLocal)) : null) ?? main.title;
      const originalTitle = first((r) => (r.originalTitle !== title ? r.originalTitle : null)) ?? first((r) => (r.provider === 'mal' && r.title !== title ? r.title : null));
      const withPoster = list.find((r) => r.posterRef !== null);
      return {
        date: first((r) => r.releaseDate),
        // TMDB 의 "스페셜"(시즌 0)은 날짜가 뒤섞여 있어 맨 뒤로
        last: main.provider === 'tmdb' && main.type === 'special',
        item: {
          id: (withPoster ?? main).id,
          type: first((r) => (r.type === 'other' ? null : r.type)) ?? ('other' as const),
          relation: first((r) => r.relation),
          current: list.some((r) => keyOf(r) === root),
          title,
          originalTitle,
          year: first((r) => (year(r) ? Number(year(r)) : null)),
          episodes: first((r) => r.episodes),
          posterVersion: withPoster?.posterRef?.slice(-12) ?? null,
          links: list.map((r) => ({ provider: r.provider, url: pageOf(r) })),
          keys: keysOf(list),
        },
      };
    })
    .sort((a, b) => Number(a.last) - Number(b.last) || (a.date ?? '9999').localeCompare(b.date ?? '9999') || compareTitles(a.item.title, b.item.title))
    .map((x) => x.item);
}
