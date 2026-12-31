import type { InfoKind, InfoLang } from '../../types/info.js';
import { badAnswer, count, date, record, records, requestJson, text, yearOf, type InfoProvider, type Json } from './provider.js';
import type { FoundItem } from './series.js';
import { MediaError } from '../errors.js';
import { parseWatch, type FoundWatch } from './watch.js';

// ── TMDB (https://developer.themoviedb.org) — 포스터·한국어 제목·기본 정보·볼 수 있는 곳 ────
//
// 약관(https://www.themoviedb.org/api-terms-of-use): 비상업용만 무료, 받은 정보를 6개월 넘게 보관하지 않음,
// 로고와 출처 문구 표시(화면), AI·기계 학습에 쓰지 않음.

const NAME = 'TMDB';
const API = 'https://api.themoviedb.org/3';
const ANIMATION = 16;
const LANG: Record<InfoLang, string> = { ko: 'ko-KR', en: 'en-US' };
const POSTER = /^[A-Za-z0-9_-]{1,100}\.(jpg|jpeg|png|webp)$/;

function poster(v: unknown): string | null {
  const file = typeof v === 'string' ? v.replace(/^\//, '') : '';
  return POSTER.test(file) ? file : null;
}

/** v3 키(32자)는 api_key, 그 밖(읽기 전용 액세스 토큰)은 Bearer */
function get(key: string, path: string, params: Record<string, string> = {}): Promise<Json> {
  const q = new URLSearchParams(params);
  const v3 = /^[0-9a-f]{32}$/i.test(key);
  if (v3) q.set('api_key', key);
  return requestJson(NAME, `${API}${path}?${q}`, v3 ? {} : { authorization: `Bearer ${key}` });
}

/** tv 와 movie 는 같은 뜻의 칸 이름이 다르다 */
function names(r: Json, kind: InfoKind) {
  return kind === 'tv'
    ? { title: text(r['name'], 300), originalTitle: text(r['original_name'], 300), releaseDate: date(r['first_air_date']) }
    : { title: text(r['title'], 300), originalTitle: text(r['original_title'], 300), releaseDate: date(r['release_date']) };
}

export const tmdb: InfoProvider = {
  id: 'tmdb',
  name: NAME,
  integration: {
    id: 'tmdb',
    name: 'TMDB 작품 정보',
    description:
      '미디어 기록의 포스터·한국어 제목·기본 정보와 볼 수 있는 곳(자료 제공 JustWatch). TMDB 계정의 무료 API 키(또는 읽기 액세스 토큰)를 넣으면 켜집니다. 비상업용만 무료이고, "정보 찾기"를 누를 때 작품 제목이, 작품을 추가할 때 검색어가, MyAnimeList 작품을 연결하거나 다시 받을 때 한국어 제목을 찾으려고 그 원제가 TMDB로 전송됩니다.',
    usedBy: '미디어 기록 — 정보 찾기, 받은 정보 갱신(5개월마다)',
    homepage: 'https://www.themoviedb.org/settings/api',
    keyMode: 'required',
    check: async ({ key }) => void (await get(key ?? '', '/authentication')),
  },
  refreshDays: 150,
  keepDays: 180,
  dropWhenGone: false,

  async search(key, query, kind, lang) {
    const body = await get(key, `/search/${kind}`, { query, language: LANG[lang], include_adult: 'false', page: '1' });
    return records(body['results']).flatMap((r) => {
      const { title, originalTitle, releaseDate } = names(r, kind);
      const id = count(r['id']);
      if (!title || id === null) return [];
      return {
        provider: 'tmdb' as const,
        kind,
        format: kind, // OVA·스페셜을 나누어 주지 않는다
        externalId: String(id),
        title,
        titleLocal: null,
        titleLocalFrom: null,
        originalTitle,
        year: yearOf(releaseDate),
        overview: text(r['overview'], 300),
        isAnimation: Array.isArray(r['genre_ids']) && r['genre_ids'].includes(ANIMATION),
        poster: poster(r['poster_path']),
        seasons: null,
        episodes: null,
      };
    });
  },

  async details(key, kind, externalId, lang) {
    const r = await get(key, `/${kind}/${externalId}`, { language: LANG[lang] });
    const { title, originalTitle, releaseDate } = names(r, kind);
    if (!title) throw badAnswer(NAME);
    return {
      title,
      originalTitle,
      overview: text(r['overview'], 5000),
      releaseDate,
      seasons: kind === 'tv' ? count(r['number_of_seasons']) : null,
      episodes: kind === 'tv' ? count(r['number_of_episodes']) : null,
      // 번호 하나가 시리즈 전체라, 시즌이 여럿이면 어느 시즌의 화수인지 알 수 없다. 'Canceled'는 다 나온 화수인지 몰라 빼 둔다
      finalEpisodes: kind === 'tv' && r['status'] === 'Ended' && r['number_of_seasons'] === 1 ? count(r['number_of_episodes']) : null,
      genres: records(r['genres']).flatMap((g) => text(g['name'], 60) ?? []),
      poster: poster(r['poster_path']),
    };
  },

  isPoster: (p) => POSTER.test(p),
  posterUrl: (p, size) => `https://image.tmdb.org/t/p/${size === 'small' ? 'w154' : 'w342'}/${p}`,
};

/** 고른 나라에서 볼 수 있는 곳 (details 의 append_to_response 로 함께 받지 않고 문서에 있는 주소로) */
export async function watchIn(key: string, kind: InfoKind, externalId: string, regions: string[]): Promise<FoundWatch> {
  return parseWatch(await get(key, `/${kind}/${externalId}/watch/providers`), regions, poster);
}

const found = (externalId: string, type: FoundItem['type'], r: Json): FoundItem[] => {
  const title = text(r['name'], 300) ?? text(r['title'], 300);
  return title
    ? [{
        externalId, type, relation: null, title, titleLocal: null, sameAs: [],
        originalTitle: text(r['original_title'], 300) ?? text(r['original_name'], 300),
        releaseDate: date(r['air_date']) ?? date(r['release_date']) ?? date(r['first_air_date']),
        episodes: count(r['episode_count']) ?? count(r['number_of_episodes']),
        poster: poster(r['poster_path']),
      }]
    : [];
};

/** 한 작품의 시리즈 구성을 받을 때의 요청 수 (포스터는 빼고) */
const MAX_REQUESTS = 10;

export interface TmdbRoot {
  kind: InfoKind;
  id: string;
}

/**
 * 시리즈 구성: 시리즈면 시즌(요청 하나), 영화면 그 영화와 컬렉션의 영화들(요청 하나나 둘).
 * TMDB 는 시리즈와 극장판을 잇지 않으므로, 극장판의 번호는 부르는 쪽이 Wikidata 에서 알아 와 roots 에 넣는다.
 * 첫째를 못 받으면 오류, 나머지는 없어졌으면 넘어간다.
 */
export async function tmdbSeries(call: <T>(fn: (key: string) => Promise<T>) => Promise<T>, roots: TmdbRoot[], lang: InfoLang): Promise<FoundItem[]> {
  const params = { language: LANG[lang] };
  const out = new Map<string, FoundItem>();
  const add = (list: FoundItem[]) => list.forEach((x) => out.has(x.externalId) || out.set(x.externalId, x));
  let left = MAX_REQUESTS;
  const ask = (path: string): Promise<Json> => {
    left--;
    return call((key) => get(key, path, params));
  };
  for (const [i, { kind, id }] of roots.entries()) {
    if (left <= 0) break;
    if (out.has(`movie:${id}`) && kind === 'movie') continue; // 앞 영화의 컬렉션에 있었음
    try {
      const r = await ask(`/${kind}/${id}`);
      if (kind === 'tv') {
        const seasons = records(r['seasons']).filter((s) => Number.isInteger(s['season_number']));
        add(seasons.flatMap((s) => found(`season:${id}:${String(s['season_number'])}`, s['season_number'] === 0 ? 'special' : 'season', s)));
        continue;
      }
      const collection = count(record(r['belongs_to_collection'])['id']);
      if (collection !== null && left > 0) {
        const parts = records((await ask(`/collection/${collection}`))['parts']);
        add(parts.flatMap((p) => (count(p['id']) === null ? [] : found(`movie:${String(p['id'])}`, 'movie', p))));
      }
      add(found(`movie:${id}`, 'movie', r));
    } catch (err) {
      if (i === 0 || !(err instanceof MediaError && err.code === 'INFO_NOT_FOUND')) throw err;
    }
  }
  return [...out.values()];
}

/** 사용자가 더한 작품 하나 */
export async function tmdbItem(key: string, kind: InfoKind, id: string, lang: InfoLang): Promise<FoundItem> {
  const [item] = found(`${kind}:${id}`, kind, await get(key, `/${kind}/${id}`, { language: LANG[lang] }));
  if (!item) throw badAnswer(NAME);
  return item;
}

export const serviceLogoUrl = (logoPath: string): string => `https://image.tmdb.org/t/p/w92/${logoPath}`;
