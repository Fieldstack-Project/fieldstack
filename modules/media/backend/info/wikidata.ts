import type { InfoCandidate, InfoKind, InfoLang } from '../../types/info.js';
import { badAnswer, record, records, requestJson, text, yearOf, type InfoDetails, type InfoProvider, type Json } from './provider.js';

// ── Wikidata (https://www.wikidata.org/wiki/Wikidata:Data_access) — 키 없이 원제·한국어 제목 ─────────
//
// 내용은 CC0 라 보관 기한이 없다. 포스터는 거의 없어 쓰지 않는다.
// TMDB·MyAnimeList 번호가 함께 있어, 한국어 제목으로 찾지 못하는 MyAnimeList 를 이어 주는 데도 쓴다.

const NAME = 'Wikidata';
const API = 'https://www.wikidata.org/w/api.php';
/** 위키미디어는 앱을 알아볼 수 있는 User-Agent 를 요구한다 — 사용자·서버 정보는 넣지 않는다 */
const HEADERS = { 'User-Agent': 'self-hosted-media-log/1.0' };

/** 속성: 종류 P31, 시작 P580, 공개 P577, 화수 P1113, MAL P4086, AniList P8729, TMDB 시리즈 P4983·영화 P4947 */
const MOVIE_TYPES = new Set(['Q20650540']); // 애니메이션 영화(일본)
const ANIME_TYPES = new Set(['Q63952888', 'Q100269041', 'Q220898', 'Q1107', ...MOVIE_TYPES]); // TV 시리즈·시즌·OVA·애니
const ITEM = /^Q[1-9]\d{0,11}$/;

export interface WikidataHit extends InfoCandidate {
  malIds: string[];
  tmdbId: string | null;
}

const get = (params: Record<string, string>): Promise<Json> =>
  requestJson(NAME, `${API}?${new URLSearchParams({ format: 'json', formatversion: '2', ...params })}`, HEADERS);

function values(entity: Json, property: string): unknown[] {
  return records(record(entity['claims'])[property]).map((c) => record(record(c['mainsnak'])['datavalue'])['value']);
}
const ids = (entity: Json, property: string): string[] => values(entity, property).filter((v): v is string => typeof v === 'string' && /^\d{1,10}$/.test(v));
const label = (entity: Json, lang: string): string | null => text(record(record(entity['labels'])[lang])['value'], 300);

/** 가장 이른 날짜 — 시작(P580)이 있으면 그것, 없으면 공개(P577). 정밀도에 맞춰 'YYYY'·'YYYY-MM'·'YYYY-MM-DD' */
function releaseDate(entity: Json): string | null {
  for (const p of ['P580', 'P577']) {
    const days = values(entity, p)
      .map((v) => /^\+(\d{4})-(\d{2})-(\d{2})T/.exec(String(record(v)['time'])))
      .flatMap((m) => (m ? [[m[1], m[2], m[3]].filter((x, i) => i === 0 || x !== '00').join('-')] : []));
    if (days.length > 0) return days.sort()[0]!;
  }
  return null;
}

function parse(entity: Json, lang: InfoLang): { kind: InfoKind; anime: boolean; malIds: string[]; tmdbId: string | null; details: InfoDetails | null } {
  const types = values(entity, 'P31').map((v) => String(record(v)['id']));
  const malIds = ids(entity, 'P4086');
  const movieId = ids(entity, 'P4947')[0] ?? null;
  const kind: InfoKind = types.some((x) => MOVIE_TYPES.has(x)) || movieId !== null ? 'movie' : 'tv';
  const title = label(entity, lang) ?? label(entity, 'ko') ?? label(entity, 'ja') ?? label(entity, 'en');
  const episodes = Number(record(values(entity, 'P1113')[0])['amount']);
  return {
    kind,
    anime: types.some((x) => ANIME_TYPES.has(x)) || malIds.length > 0 || ids(entity, 'P8729').length > 0,
    malIds,
    tmdbId: kind === 'movie' ? movieId : (ids(entity, 'P4983')[0] ?? null),
    details: title
      ? {
          title,
          titleLocal: null,
          originalTitle: label(entity, 'ja'),
          overview: null,
          releaseDate: releaseDate(entity),
          seasons: null,
          episodes: kind === 'tv' && Number.isInteger(episodes) && episodes > 0 ? episodes : null,
          genres: [],
          poster: null,
        }
      : null,
  };
}

async function entities(list: string[]): Promise<Json[]> {
  if (list.length === 0) return [];
  const body = await get({ action: 'wbgetentities', ids: list.join('|'), props: 'labels|claims', languages: 'ko|ja|en' });
  const all = record(body['entities']);
  return list.map((id) => record(all[id])).filter((e) => e['id'] !== undefined && e['missing'] === undefined);
}

/** 애니메이션 작품만 (만화·음반·동음이의 문서는 뺌) — TMDB·MAL 번호와 함께 */
export async function findItems(query: string, kinds: InfoKind[], lang: InfoLang): Promise<WikidataHit[]> {
  const language = /[가-힣]/.test(query) ? 'ko' : /[\u3040-\u30ff\u4e00-\u9fff]/.test(query) ? 'ja' : 'en';
  const body = await get({ action: 'wbsearchentities', search: query, language, uselang: language, type: 'item', limit: '20' });
  const found = records(body['search']).map((x) => String(x['id'])).filter((id) => ITEM.test(id));
  return (await entities(found)).flatMap((e) => {
    const p = parse(e, lang);
    if (!p.anime || !p.details || !kinds.includes(p.kind)) return [];
    const { title, originalTitle, episodes } = p.details;
    return {
      provider: 'wikidata' as const,
      kind: p.kind,
      externalId: String(e['id']),
      title,
      titleLocal: null,
      originalTitle,
      year: yearOf(p.details.releaseDate),
      overview: null,
      isAnimation: true,
      poster: null,
      seasons: null,
      episodes,
      malIds: p.malIds,
      tmdbId: p.tmdbId,
    };
  });
}

/** MyAnimeList 번호로 한국어 제목 찾기 */
export async function koreanTitleOfMal(malId: string): Promise<string | null> {
  const body = await get({ action: 'query', list: 'search', srsearch: `haswbstatement:P4086=${malId}`, srlimit: '1' });
  const id = String(records(record(body['query'])['search'])[0]?.['title'] ?? '');
  const [entity] = ITEM.test(id) ? await entities([id]) : [];
  return entity ? label(entity, 'ko') : null;
}

export const wikidata: InfoProvider = {
  id: 'wikidata',
  name: NAME,
  integration: {
    id: 'wikidata',
    name: 'Wikidata 작품 정보',
    description: '미디어 기록의 원제·한국어 제목 (키 없음, 포스터 없음). "정보 찾기"를 누를 때 작품 제목이 Wikidata로 전송됩니다. 쓰지 않으려면 멈추세요.',
    usedBy: '미디어 기록 — 정보 찾기',
    homepage: 'https://www.wikidata.org',
    keyMode: 'none',
    check: async () => void (await entities(['Q1107'])),
  },
  refreshDays: null,
  keepDays: null,
  dropWhenGone: false,

  search: (_key, query, kind, lang) => findItems(query, [kind], lang),
  async details(_key, _kind, externalId, lang) {
    const [entity] = await entities([externalId]);
    const d = entity ? parse(entity, lang).details : null;
    if (!d) throw badAnswer(NAME);
    return d;
  },
  isPoster: () => false,
  posterUrl: () => '',
};
