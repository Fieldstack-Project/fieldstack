import type { InfoCandidate, InfoKind, InfoLang, InfoProviderId } from '../../types/info.js';
import type { BookOriginCandidate, BookType } from '../../types/index.js';
import type { LabeledItem } from './korean-title.js';
import { badAnswer, record, records, requestJson, text, yearOf, type InfoDetails, type InfoProvider, type Json } from './provider.js';
import type { FoundItem } from './series.js';

// ── Wikidata (https://www.wikidata.org/wiki/Wikidata:Data_access) — 키 없이 원제·한국어 제목 ─────────
//
// 내용은 CC0 라 보관 기한이 없다. 포스터는 거의 없어 쓰지 않는다.
// TMDB·MyAnimeList 번호가 함께 있어, 한국어 제목으로 찾지 못하는 MyAnimeList 를 이어 주는 데도 쓴다.

const NAME = 'Wikidata';
const API = 'https://www.wikidata.org/w/api.php';
/** 위키미디어는 앱을 알아볼 수 있는 User-Agent 를 요구한다 — 사용자·서버 정보는 넣지 않는다 */
const HEADERS = { 'User-Agent': 'self-hosted-media-log/1.0' };

/** 속성: 종류 P31, 시작 P580, 공개 P577, 화수 P1113, MAL P4086, AniList P8729, TMDB 시리즈 P4983·영화 P4947 */
const OVA_TYPE = 'Q220898';
const TV_TYPES = new Set(['Q63952888', 'Q100269041']); // TV 시리즈·시즌
const MOVIE_TYPES = new Set(['Q20650540']); // 애니메이션 영화(일본)
const ANIME_TYPES = new Set(['Q63952888', 'Q100269041', OVA_TYPE, 'Q1107', ...MOVIE_TYPES]); // TV 시리즈·시즌·OVA·애니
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

function parse(entity: Json, lang: InfoLang): { kind: InfoKind; format: 'movie' | 'ova' | 'tv' | null; anime: boolean; malIds: string[]; tmdbId: string | null; details: InfoDetails | null } {
  const types = values(entity, 'P31').map((v) => String(record(v)['id']));
  const malIds = ids(entity, 'P4086');
  const movieId = ids(entity, 'P4947')[0] ?? null;
  const kind: InfoKind = types.some((x) => MOVIE_TYPES.has(x)) || movieId !== null ? 'movie' : 'tv';
  const title = label(entity, lang) ?? label(entity, 'ko') ?? label(entity, 'ja') ?? label(entity, 'en');
  const episodes = Number(record(values(entity, 'P1113')[0])['amount']);
  return {
    kind,
    format: kind === 'movie' ? 'movie' : types.includes(OVA_TYPE) ? 'ova' : types.some((x) => TV_TYPES.has(x)) ? 'tv' : null,
    anime: types.some((x) => ANIME_TYPES.has(x)) || malIds.length > 0 || ids(entity, 'P8729').length > 0,
    malIds,
    tmdbId: kind === 'movie' ? movieId : (ids(entity, 'P4983')[0] ?? null),
    details: title
      ? {
          title,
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
      format: p.format,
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

/** 이 속성 값 중 하나를 가진 항목들 ('P4086=5001'). and: 그중 이것도 하나 가진 것만 */
async function itemsWith(statements: string[], limit: number, and: string[] = []): Promise<Json[]> {
  if (statements.length === 0) return [];
  const srsearch = [statements, and].filter((x) => x.length > 0).map((x) => `haswbstatement:${x.join('|')}`).join(' ');
  const body = await get({ action: 'query', list: 'search', srsearch, srlimit: String(limit) });
  return entities(records(record(body['query'])['search']).map((x) => String(x['title'])).filter((id) => ITEM.test(id)));
}

/** MyAnimeList 번호를 가진 항목들의 이름 — 번호가 몇 개든 요청 둘 (한국어 제목을 고르는 것은 korean-title.ts) */
export async function namesOfMal(malIds: string[]): Promise<LabeledItem[]> {
  const items = await itemsWith(malIds.map((id) => `P4086=${id}`), 50);
  return items.map((e) => ({ ko: label(e, 'ko'), ja: label(e, 'ja'), malIds: ids(e, 'P4086') }));
}

/** 연결한 작품의 Wikidata 항목 (시리즈와 시즌이 나뉘어 있으면 여럿) */
export async function itemsOf(provider: InfoProviderId, kind: InfoKind, externalId: string): Promise<Json[]> {
  if (provider === 'wikidata') return entities([externalId]);
  return itemsWith([`${provider === 'mal' ? 'P4086' : kind === 'movie' ? 'P4947' : 'P4983'}=${externalId}`], 5);
}

/** 항목에 적힌 다른 공급자의 번호 */
export function idsOf(items: Json[]): { mal: string[]; tmdb: { kind: InfoKind; id: string } | null } {
  const mal = [...new Set(items.flatMap((e) => ids(e, 'P4086')))];
  const [movie, tv] = [items.flatMap((e) => ids(e, 'P4947'))[0], items.flatMap((e) => ids(e, 'P4983'))[0]];
  return { mal, tmdb: tv ? { kind: 'tv', id: tv } : movie ? { kind: 'movie', id: movie } : null };
}

const refs = (entity: Json, property: string): string[] => values(entity, property).map((v) => String(record(v)['id'])).filter((id) => ITEM.test(id));

const MAX_SERIES = 20;
const isAnime = (e: Json): boolean => parse(e, 'en').anime;
const unique = (list: Json[]): Json[] => [...new Map(list.map((e) => [String(e['id']), e])).values()];

export interface Related {
  /** 연결한 작품의 항목과, 그 시즌이 속한 애니 시리즈 */
  shows: Json[];
  /** shows 까지 포함해 이어지는 작품 전부 */
  all: Json[];
}

/**
 * 이어지는 작품 찾기. TV 시리즈 항목에는 시즌·극장판이 적혀 있지 않은 일이 많아 거꾸로 찾는다:
 *   - 이 작품(또는 같은 시리즈)에 속한다(P179)고 적은 것 — 시즌
 *   - 이 작품을 바탕으로 했다(P144)고 적은 것 — 스핀오프
 *   - 같은 원작(P144)의 애니메이션 영화 — 극장판. 같은 원작의 다른 TV 시리즈는 다시 만든 것일 수 있어 넣지 않는다
 *   - 앞·뒤 작품(P155·P156)
 * 요청은 많아야 여섯.
 */
export async function relatedItems(items: Json[]): Promise<Related> {
  const parents = [...new Set(items.flatMap((e) => refs(e, 'P179')))].slice(0, 3);
  const shows = unique([...items, ...(await entities(parents)).filter(isAnime)]);
  const ids = shows.map((e) => String(e['id'])).slice(0, 8);
  const types = [...[...ANIME_TYPES].map((x) => `P31=${x}`), 'P4086'];
  const belongs = await itemsWith([...new Set([...ids, ...parents])].map((id) => `P179=${id}`).concat(ids.map((id) => `P144=${id}`)), MAX_SERIES, types);
  const sources = [...new Set(shows.flatMap((e) => refs(e, 'P144')))].slice(0, 3);
  const films = await itemsWith(sources.map((id) => `P144=${id}`), MAX_SERIES, [...MOVIE_TYPES].map((x) => `P31=${x}`));
  const around = [...new Set(items.flatMap((e) => [...refs(e, 'P155'), ...refs(e, 'P156')]))].slice(0, MAX_SERIES);
  return { shows, all: unique([...shows, ...belongs, ...films, ...(await entities(around))]) };
}

/** MAL 에서 시작할 번호: 연결한 작품의 것, 없으면 그 시리즈의 앞쪽 시즌 셋, 그것도 없으면 아무 작품 하나 (나머지는 MAL 이 이어 준다) */
export function malRootsOf(items: Json[], { shows, all }: Related): string[] {
  const own = idsOf(items).mal;
  if (own.length > 0) return own;
  const showIds = new Set(shows.map((e) => String(e['id'])));
  const byDate = all.filter((e) => ids(e, 'P4086').length > 0).sort((a, b) => (releaseDate(a) ?? '9999').localeCompare(releaseDate(b) ?? '9999'));
  const seasons = byDate.filter((e) => refs(e, 'P179').some((x) => showIds.has(x)) && parse(e, 'en').kind === 'tv');
  return idsOf(seasons.length > 0 ? seasons.slice(0, 3) : byDate.slice(0, 1)).mal;
}

/** 이어지는 애니메이션 영화의 TMDB 번호, 개봉 순서대로 */
export function tmdbMoviesOf(all: Json[]): string[] {
  const films = all.filter((e) => isAnime(e) && parse(e, 'en').kind === 'movie').sort((a, b) => (releaseDate(a) ?? '9999').localeCompare(releaseDate(b) ?? '9999'));
  return [...new Set(films.flatMap((e) => ids(e, 'P4947').slice(0, 1)))];
}

/** MAL 번호를 가진 항목 (한국어 제목과 TMDB 번호를 보태려고). 이미 아는 것은 다시 묻지 않는다 */
export async function withMalIds(all: Json[], malIds: string[]): Promise<Json[]> {
  const known = new Set(all.flatMap((e) => ids(e, 'P4086')));
  return unique([...all, ...(await itemsWith(malIds.filter((id) => !known.has(id)).slice(0, 50).map((id) => `P4086=${id}`), 50))]);
}

/** 시리즈 구성에 보일 모양으로 */
export function wikidataSeries(items: Json[], all: Json[], lang: InfoLang): FoundItem[] {
  const before = new Set(items.flatMap((e) => refs(e, 'P155')));
  const after = new Set(items.flatMap((e) => refs(e, 'P156')));
  return all.flatMap((e) => {
    const p = parse(e, lang);
    if (!p.anime || !p.details) return [];
    const id = String(e['id']);
    const movie = p.kind === 'movie';
    return {
      externalId: id,
      type: movie ? ('movie' as const) : ('other' as const),
      relation: before.has(id) ? ('prequel' as const) : after.has(id) ? ('sequel' as const) : null,
      title: p.details.title,
      titleLocal: null,
      originalTitle: p.details.originalTitle,
      releaseDate: p.details.releaseDate,
      episodes: p.details.episodes,
      poster: null,
      // TMDB 의 시리즈 번호는 시즌 하나와 같지 않으므로 영화만
      sameAs: [...p.malIds.map((x) => `mal:${x}`), ...(movie && p.tmdbId ? [`tmdb:movie:${p.tmdbId}`] : [])],
    };
  });
}

// ── 원작 도서 ────────────────────────────────────────────────────────

/** 종류(P31) → 도서 종류. 여기 없으면 작가나 MAL 만화 번호가 있을 때만 책으로 본다 */
const BOOK_KINDS: Record<string, BookType> = {
  Q21198342: 'manga', // 만화 시리즈
  Q8274: 'manga',
  Q865484: 'manga', // 4컷 만화
  Q74262765: 'manga', // 한국 만화 시리즈
  Q137637896: 'manga', // 중국 만화 시리즈
  Q14406742: 'manga', // 코믹북 시리즈
  Q104213567: 'light_novel',
  Q747381: 'light_novel',
  Q1667921: 'novel', // 소설 시리즈
  Q8261: 'novel',
  Q7978994: 'webtoon',
  Q213369: 'webtoon', // 웹코믹
};
const NOT_BOOKS = new Set(['Q7889', 'Q196600', ...ANIME_TYPES]); // 게임·미디어 프랜차이즈·애니
const MAX_ORIGINS = 10;

/** 애니의 "원작"(P144) 중 책인 것 — 원제·한국어 제목·글(P50)·그림(P110) */
export async function originsOf(items: Json[], lang: InfoLang): Promise<BookOriginCandidate[]> {
  const found = await entities([...new Set(items.flatMap((e) => refs(e, 'P144')))].slice(0, MAX_ORIGINS));
  const books = found.flatMap((e) => {
    const types = refs(e, 'P31');
    const bookType = types.map((x) => BOOK_KINDS[x]).find((x) => x !== undefined) ?? null;
    const [authors, artists] = [refs(e, 'P50'), refs(e, 'P110')];
    const isBook = bookType !== null || (!types.some((x) => NOT_BOOKS.has(x)) && (authors.length > 0 || ids(e, 'P4087').length > 0));
    return isBook ? [{ e, bookType, authors, artists }] : [];
  });
  const people = [...new Set(books.flatMap((b) => [...b.authors, ...b.artists]))].slice(0, 50);
  const names = new Map((await entities(people)).map((e) => [String(e['id']), label(e, lang) ?? label(e, 'ja') ?? label(e, 'en') ?? label(e, 'ko')]));
  const namesOf = (list: string[]) => list.flatMap((id) => names.get(id) ?? []);
  return books.map(({ e, bookType, authors, artists }) => ({
    originId: String(e['id']),
    titleKo: label(e, 'ko'),
    // 원제(P1476)가 있으면 그것, 없으면 일본어 이름
    originalTitle: values(e, 'P1476').map((v) => text(record(v)['text'], 300)).find((x) => x !== null) ?? label(e, 'ja') ?? label(e, 'en'),
    bookType,
    authors: namesOf(authors),
    // 글과 그림이 같은 사람이면 한 번만
    artists: namesOf(artists.filter((x) => !authors.includes(x))),
    year: yearOf(releaseDate(e)),
  }));
}

export const wikidata: InfoProvider = {
  id: 'wikidata',
  name: NAME,
  integration: {
    id: 'wikidata',
    name: 'Wikidata 작품 정보',
    description: '미디어 기록의 원제·한국어 제목, 시리즈 구성, 도서의 원작 (키 없음, 포스터 없음). "정보 찾기"를 누를 때 작품 제목이, 작품을 추가할 때 검색어가, 시리즈 구성과 원작을 찾을 때 연결한 작품의 번호가 Wikidata로 전송됩니다. 쓰지 않으려면 멈추세요.',
    usedBy: '미디어 기록 — 정보 찾기, 시리즈 구성, 원작 찾기',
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
