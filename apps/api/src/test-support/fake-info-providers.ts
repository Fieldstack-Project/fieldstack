// ── 가짜 작품 정보 공급자 (TMDB · MyAnimeList · Wikidata) ─────────────────────
//
// 전역 fetch 중 이 공급자들로 가는 것만 가로채 답한다 (다른 요청은 그대로) — 시험·미리보기에서 밖으로 나가지 않게.
// 답의 모양은 공급자 문서와 같게. 작품은 모두 지어낸 것.
// 이 파일은 다른 파일을 import 하지 않는다 (node --import 로도 쓸 수 있게).

interface FakeWatch {
  flatrate?: number[];
  rent?: number[];
  buy?: number[];
}

export interface FakeTitle {
  kind: 'tv' | 'movie';
  ko: string;
  en: string;
  ja: string;
  date: string;
  episodes?: number;
  seasons?: number;
  anime: boolean;
  poster: boolean;
  /** 공급자마다의 번호 — 없으면 그 공급자에는 없는 작품 */
  tmdb?: number;
  mal?: number;
  wikidata?: string;
  /** 한국에서 볼 수 있는 곳 (FAKE_SERVICES 번호) — 없으면 KR 이 빠진 답 */
  watch?: FakeWatch;
  /** 일본에서 볼 수 있는 곳 */
  watchJp?: FakeWatch;
  /** TMDB 시즌 목록 (시즌 번호 0 은 스페셜) */
  seasonList?: { n: number; ko: string; en: string; date: string | null; episodes: number }[];
  /** TMDB 컬렉션 번호 (영화) */
  collection?: number;
  /** MAL 의 관련 작품: 번호와 관계 */
  related?: [mal: number, relation: string][];
  /** 방영이 끝났는지 (없으면 상태를 주지 않음) */
  airing?: 'ended' | 'ongoing' | 'canceled';
  /** MAL 의 media_type (없으면 kind) */
  malType?: string;
  /** Wikidata: 시리즈(P179), 앞 작품(P155), 원작(P144) */
  series?: string;
  follows?: string;
  basedOn?: string[];
}

/** 지어낸 책과 사람 (Wikidata) */
export const FAKE_BOOKS: Record<string, { type: string; ko?: string; ja: string; authors?: string[]; artists?: string[]; malManga?: number; date?: string }> = {
  Q9900: { type: 'Q21198342', ko: '가짜 만화', ja: 'ニセ星の漫画', authors: ['Q9801'], artists: ['Q9802', 'Q9801'], date: '2015-03-01' },
  Q9901: { type: 'Q104213567', ja: 'ニセ星の小説', authors: ['Q9802'] },
  Q9902: { type: 'Q7889', ko: '가짜 게임', ja: 'ニセゲーム', authors: ['Q9801'] },
  Q9903: { type: 'Q999', ja: '作者も番号もない何か' },
};
export const FAKE_PEOPLE: Record<string, { ko?: string; ja: string }> = { Q9801: { ko: '가짜 작가', ja: 'ニセ作家' }, Q9802: { ja: 'ニセ絵師' } };

export const FAKE_TMDB_KEY = 'fake-tmdb-read-access-token';
export const FAKE_MAL_KEY = 'fake-mal-client-id';

/** 지어낸 서비스: 번호 → 이름. 번호가 작을수록 앞(display_priority) */
export const FAKE_SERVICES: Record<number, string> = { 901: '가짜플릭스', 902: 'Fakeving', 903: '가짜웨이브', 904: 'Fake Play', 905: '가짜디즈', 906: 'Fake Store', 907: 'ニセNEXT' };

export const FAKE_TITLES: FakeTitle[] = [
  { kind: 'tv', ko: '가짜 별의 노래', en: 'Song of Fake Stars', ja: 'ニセ星の歌', date: '2023-04-08', seasons: 2, episodes: 24, anime: true, poster: true, tmdb: 1001, wikidata: 'Q9001', watch: { flatrate: [902, 901], buy: [906] }, watchJp: { flatrate: [907] }, basedOn: ['Q9900', 'Q9901', 'Q9902', 'Q9903'] },
  { kind: 'tv', ko: '가짜 별의 노래 (애니메이션 1기)', en: 'Song of Fake Stars Season 1', ja: 'ニセ星の歌 第1期', date: '2023-04-08', episodes: 12, anime: true, poster: true, mal: 5001, wikidata: 'Q9002' },
  { kind: 'tv', ko: '가짜 별의 노래', en: 'Fake Star Song (Drama)', ja: '가짜 별의 노래', date: '2019-02-01', seasons: 1, episodes: 16, anime: false, poster: true, tmdb: 1003 },
  { kind: 'tv', ko: '두 번 만든 가짜', en: 'Twice Made Fake', ja: '二度目のニセモノ', date: '1999-10-01', seasons: 1, episodes: 50, anime: true, poster: true, tmdb: 1010 },
  { kind: 'tv', ko: '두 번 만든 가짜', en: 'Twice Made Fake', ja: '二度目のニセモノ', date: '2021-10-01', seasons: 1, episodes: 12, anime: true, poster: true, tmdb: 1011 },
  { kind: 'movie', ko: '가짜 바다의 여름', en: 'Summer of the Fake Sea', ja: 'ニセ海の夏', date: '2022-07-15', anime: true, poster: true, tmdb: 2001, mal: 5002, wikidata: 'Q9003', watch: { rent: [904, 906], buy: [906] } },
  { kind: 'tv', ko: '위키에만 있는 가짜', en: 'Fake Only In Wiki', ja: 'ウィキだけのニセモノ', date: '2010', episodes: 13, anime: true, poster: false, wikidata: 'Q9004' },
];

/**
 * TV 시즌 셋과 극장판이 섞인 시리즈. 이어진 모양은 실제 Wikidata 와 같게:
 * TV 항목(Q3100)에는 MAL 번호도 시리즈도 없고, 시즌이 TV 항목에 속하며(P179), 극장판은 같은 원작 소설(P144)로만, 스핀오프 극장판은 TV 항목(P144)으로 이어진다.
 */
export const FAKE_FRANCHISE: FakeTitle[] = [
  {
    kind: 'tv', ko: '노을 합주부', en: 'Sunset Ensemble', ja: '夕焼け合奏部', date: '2015-04-08', seasons: 3, episodes: 39, anime: true, poster: true, tmdb: 3101, wikidata: 'Q3100', basedOn: ['Q9910'],
    seasonList: [
      { n: 0, ko: '스페셜', en: 'Specials', date: '2015-06-01', episodes: 7 },
      { n: 1, ko: '시즌 1', en: 'Season 1', date: '2015-04-08', episodes: 13 },
      { n: 2, ko: '시즌 2', en: 'Season 2', date: '2016-10-06', episodes: 13 },
      { n: 3, ko: '시즌 3', en: 'Season 3', date: '2024-04-07', episodes: 13 },
    ],
  },
  { kind: 'tv', ko: '', en: 'Sunset Ensemble', ja: '夕焼け合奏部', date: '2015-04-08', episodes: 13, anime: true, poster: true, mal: 6101, wikidata: 'Q3101', series: 'Q3100', related: [[6102, 'sequel'], [6111, 'summary']] },
  // 심야 방영이라 TMDB 와 날짜가 하루 다름
  { kind: 'tv', ko: '', en: 'Sunset Ensemble 2', ja: '夕焼け合奏部2', date: '2016-10-05', episodes: 13, anime: true, poster: true, mal: 6102, wikidata: 'Q3102', series: 'Q3100', related: [[6101, 'prequel'], [6112, 'summary'], [6113, 'side_story'], [6114, 'sequel']] },
  { kind: 'tv', ko: '', en: 'Sunset Ensemble 3', ja: '夕焼け合奏部3', date: '2024-04-07', episodes: 13, anime: true, poster: true, mal: 6103, wikidata: 'Q3103', series: 'Q3100', related: [[6114, 'prequel']] },
  { kind: 'movie', ko: '극장판 노을 합주부 ~어서 오세요 합주부에~', en: 'Sunset Ensemble Movie 1: Welcome', ja: '劇場版 夕焼け合奏部 ようこそ', date: '2016-04-23', anime: true, poster: true, tmdb: 3111, mal: 6111, wikidata: 'Q3111', basedOn: ['Q9910'], collection: 78 },
  { kind: 'movie', ko: '극장판 노을 합주부 ~닿았으면 하는 멜로디~', en: 'Sunset Ensemble Movie 2: Melody', ja: '劇場版 夕焼け合奏部 届けたい', date: '2017-09-30', anime: true, poster: true, tmdb: 3112, mal: 6112, wikidata: 'Q3112', basedOn: ['Q9910'], collection: 78 },
  { kind: 'movie', ko: '리라와 파랑새', en: 'Lyra and the Blue Bird', ja: 'リラと青い鳥', date: '2018-04-21', anime: true, poster: true, tmdb: 3113, mal: 6113, wikidata: 'Q3113', basedOn: ['Q3100'] },
  { kind: 'movie', ko: '극장판 노을 합주부 ~약속의 피날레~', en: 'Sunset Ensemble Movie: Promised Finale', ja: '劇場版 夕焼け合奏部 誓い', date: '2019-04-19', anime: true, poster: true, tmdb: 3114, mal: 6114, wikidata: 'Q3114', basedOn: ['Q9910'], collection: 78, related: [[6103, 'sequel']] },
  // 어디에도 이어져 있지 않아 저절로는 못 찾는 단편
  { kind: 'movie', ko: '노을 합주부 특별 연주회', en: 'Sunset Ensemble Special Concert', ja: '夕焼け合奏部 特別演奏会', date: '2023-08-04', anime: true, poster: true, tmdb: 3115, mal: 6115 },
  // 같은 소설의 오래된 다른 TV 시리즈 — 시리즈 구성에 넣지 않는다
  { kind: 'tv', ko: '노을 합주부 (옛 시리즈)', en: 'Sunset Ensemble (2005)', ja: '夕焼け合奏部 旧作', date: '2005-04-01', episodes: 26, anime: true, poster: true, tmdb: 3190, mal: 6190, wikidata: 'Q3190', basedOn: ['Q9910'] },
];

/** 1×1 PNG */
export const FAKE_POSTER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a1e1d7d10000000049454e44ae426082',
  'hex',
);

export interface FakeInfo {
  titles: FakeTitle[];
  /** 받은 요청: '서버이름 경로 검색어' (키는 빼고) */
  requests: string[];
  /** 이 글자가 들어간 요청에는 이 상태로 답한다 */
  fail: { match: string; status: number }[];
  poster: (file: string) => Buffer;
  restore(): void;
}

const HOSTS = ['api.themoviedb.org', 'image.tmdb.org', 'api.myanimelist.net', 'cdn.myanimelist.net', 'www.wikidata.org'];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const matches = (list: string[], q: string) => list.some((x) => flat(x).includes(flat(q)));

export function installFakeInfo(poster: (file: string) => Buffer = () => FAKE_POSTER): FakeInfo {
  const real = globalThis.fetch;
  const fake: FakeInfo = { titles: FAKE_TITLES.map((t) => ({ ...t })), requests: [], fail: [], poster, restore: () => void (globalThis.fetch = real) };
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!HOSTS.includes(url.hostname)) return real(input, init);
    const p = url.searchParams;
    const line = [url.hostname, url.pathname, p.get('query') ?? p.get('q') ?? p.get('search') ?? p.get('srsearch') ?? p.get('ids')].filter(Boolean).join(' ');
    fake.requests.push(line);
    const failure = fake.fail.find((f) => line.includes(f.match));
    if (failure) return json({ message: 'fake failure' }, failure.status);
    if (url.hostname === 'image.tmdb.org' || url.hostname === 'cdn.myanimelist.net') {
      return new Response(new Uint8Array(fake.poster(url.pathname)), { headers: { 'content-type': 'image/png' } });
    }
    const headers = new Headers(init?.headers);
    if (url.hostname === 'api.themoviedb.org') return tmdb(fake.titles, url, headers);
    if (url.hostname === 'api.myanimelist.net') return mal(fake.titles, url, headers);
    return wikidata(fake.titles, p, headers);
  };
  return fake;
}

function tmdb(titles: FakeTitle[], url: URL, headers: Headers): Response {
  if (headers.get('authorization') !== `Bearer ${FAKE_TMDB_KEY}`) return json({ status_code: 7, status_message: 'Invalid API key: You must be granted a valid key.', success: false }, 401);
  const lang = url.searchParams.get('language');
  const listed = (t: FakeTitle) => {
    const name = lang === 'ko-KR' ? t.ko : t.en;
    return {
      id: t.tmdb,
      ...(t.kind === 'tv' ? { name, original_name: t.ja, first_air_date: t.date } : { title: name, original_title: t.ja, release_date: t.date }),
      overview: `${name} — 지어낸 줄거리 / made-up overview.`,
      poster_path: t.poster ? `/fake${t.tmdb}.png` : null,
    };
  };
  const [, , head, second, third] = url.pathname.split('/'); // '', '3', ...
  if (head === 'authentication') return json({ success: true, status_code: 1 });
  if (head === 'search') {
    const q = url.searchParams.get('query') ?? '';
    const results = titles.filter((t) => t.tmdb && t.kind === second && matches([t.ko, t.en, t.ja], q)).map((t) => ({ ...listed(t), genre_ids: [t.anime ? 16 : 18] }));
    return json({ page: 1, results, total_pages: 1, total_results: results.length });
  }
  if (head === 'collection') {
    const parts = titles.filter((x) => x.kind === 'movie' && x.tmdb && String(x.collection) === second);
    return json({ id: Number(second), name: '가짜 컬렉션', parts: parts.map((x) => ({ ...listed(x), media_type: 'movie' })) });
  }
  const t = titles.find((x) => x.kind === head && String(x.tmdb) === second);
  if (!t) return json({ success: false, status_code: 34 }, 404);
  if (third === 'watch') {
    const service = (id: number) => ({ logo_path: `/service${id}.png`, provider_id: id, provider_name: FAKE_SERVICES[id], display_priority: id - 900 });
    const region = (code: string, watch: FakeWatch | undefined) =>
      watch && { [code]: { link: `https://www.themoviedb.org/${head}/${second}/watch?locale=${code}`, ads: [service(903)], ...Object.fromEntries(Object.entries(watch).map(([type, ids]) => [type, (ids as number[]).map(service)])) } };
    // 다른 나라와 광고·무료 구분도 실제처럼 섞여 온다
    return json({ id: t.tmdb, results: { ...region('US', { flatrate: [905] }), ...region('KR', t.watch), ...region('JP', t.watchJp) } });
  }
  return json({
    ...listed(t),
    genres: [{ id: 1, name: t.anime ? (lang === 'ko-KR' ? '애니메이션' : 'Animation') : 'Drama' }],
    ...(t.kind === 'tv' ? {
          ...(t.airing ? { status: { ended: 'Ended', ongoing: 'Returning Series', canceled: 'Canceled' }[t.airing] } : {}),
          number_of_seasons: t.seasons,
          number_of_episodes: t.episodes,
          seasons: (t.seasonList ?? []).map((x) => ({
            id: Number(t.tmdb) * 100 + x.n, season_number: x.n, name: lang === 'ko-KR' ? x.ko : x.en, air_date: x.date, episode_count: x.episodes,
            overview: '', poster_path: x.n > 0 ? `/fake${t.tmdb}s${x.n}.png` : null,
          })),
        }
      : { runtime: 100, belongs_to_collection: t.collection ? { id: t.collection, name: '가짜 컬렉션', poster_path: null } : null }),
  });
}

function mal(titles: FakeTitle[], url: URL, headers: Headers): Response {
  if (headers.get('x-mal-client-id') !== FAKE_MAL_KEY) return json({ message: 'Invalid client id', error: 'bad_request' }, 400);
  const wantsStatus = url.searchParams.get('fields')?.split(',').includes('status');
  const node = (t: FakeTitle) => ({
    ...(wantsStatus && t.airing ? { status: t.airing === 'ongoing' ? 'currently_airing' : 'finished_airing' } : {}),
    id: t.mal,
    title: t.en,
    main_picture: t.poster ? { medium: `https://cdn.myanimelist.net/images/anime/1/${t.mal}.jpg`, large: `https://cdn.myanimelist.net/images/anime/1/${t.mal}l.jpg` } : undefined,
    alternative_titles: { synonyms: [], en: t.en, ja: t.ja },
    start_date: t.date,
    synopsis: 'user written text',
    num_episodes: t.episodes ?? (t.kind === 'movie' ? 1 : 0),
    media_type: t.malType ?? t.kind,
    genres: [{ id: 1, name: 'Fantasy' }],
  });
  const id = url.pathname.split('/')[3];
  if (id !== undefined) {
    const t = titles.find((x) => String(x.mal) === id);
    const related = (t?.related ?? []).flatMap(([other, relation]) => {
      const o = titles.find((x) => x.mal === other);
      return { node: { id: other, title: o?.en ?? `Gone ${other}`, main_picture: o ? node(o).main_picture : undefined }, relation_type: relation, relation_type_formatted: relation };
    });
    return t || id === '1' ? json(t ? { ...node(t), ...(url.searchParams.get('fields')?.includes('related_anime') ? { related_anime: related } : {}) } : { id: 1 }) : json({ message: '', error: 'not_found' }, 404);
  }
  const q = url.searchParams.get('q') ?? '';
  if (q.length < 3) return json({ message: 'invalid q', error: 'bad_request' }, 400);
  // 한국어 제목은 모른다
  return json({ data: titles.filter((t) => t.mal && matches([t.en, t.ja], q)).map((t) => ({ node: node(t) })), paging: {} });
}

const typeOf = (t: FakeTitle): string => (t.kind === 'movie' ? 'Q20650540' : 'Q63952888');

function wikidata(titles: FakeTitle[], p: URLSearchParams, headers: Headers): Response {
  if (!headers.get('user-agent')) return json({}, 403);
  const all = titles.filter((t) => t.wikidata);
  if (p.get('action') === 'wbsearchentities') {
    const q = flat(p.get('search') ?? '');
    const hits = all.filter((t) => [t.ko, t.en, t.ja].some((x) => flat(x).startsWith(q)));
    // 실제처럼 애니가 아닌 항목(원작 만화)도 섞여 나온다
    return json({ search: [...(hits.length > 0 ? [{ id: 'Q9900' }] : []), ...hits.map((t) => ({ id: t.wikidata }))], success: 1 });
  }
  if (p.get('action') === 'query') {
    // 'haswbstatement:P4086=5001|P4086=5002', 빈칸으로 이으면 둘 다, 값이 없으면 그 속성이 있는 것
    const groups = (p.get('srsearch') ?? '').split(' ').map((g) => g.replace(/^haswbstatement:/, '').split('|').map((x) => x.split('=')));
    const has = (t: FakeTitle, property: string, value: string | undefined): boolean => {
      const own: Record<string, (string | number | undefined)[]> = { P31: [typeOf(t)], P4086: [t.mal], P4983: t.kind === 'tv' ? [t.tmdb] : [], P4947: t.kind === 'movie' ? [t.tmdb] : [], P179: [t.series], P144: t.basedOn ?? [] };
      const values = (own[property] ?? []).filter((x) => x !== undefined).map(String);
      return value === undefined ? values.length > 0 : values.includes(value);
    };
    const hits = all.filter((t) => groups.every((g) => g.some(([property, value]) => has(t, property!, value))));
    return json({ query: { search: hits.slice(0, Number(p.get('srlimit') ?? 10)).map((t) => ({ ns: 0, title: t.wikidata })) } });
  }
  const claim = (value: unknown) => [{ mainsnak: { snaktype: 'value', datavalue: { value } } }];
  const entities: Record<string, unknown> = {};
  for (const id of (p.get('ids') ?? '').split('|')) {
    const t = all.find((x) => x.wikidata === id);
    const names = (x: { ko?: string; ja: string }) => ({ ...(x.ko ? { ko: { language: 'ko', value: x.ko } } : {}), ja: { language: 'ja', value: x.ja } });
    const items = (list: string[] = []) => list.flatMap((x) => claim({ id: x }));
    const book = FAKE_BOOKS[id];
    if (book) {
      entities[id] = {
        id,
        labels: names(book),
        claims: {
          P31: claim({ id: book.type }), P1476: claim({ text: book.ja, language: 'ja' }), P50: items(book.authors), P110: items(book.artists),
          ...(book.date ? { P577: claim({ time: `+${book.date}T00:00:00Z` }) } : {}),
        },
      };
    } else if (FAKE_PEOPLE[id]) entities[id] = { id, labels: names(FAKE_PEOPLE[id]), claims: { P31: claim({ id: 'Q5' }) } };
    else if (!t) entities[id] = { id, missing: true };
    else {
      const [y, m = '00', d = '00'] = t.date.split('-');
      entities[id] = {
        id,
        labels: { ko: { language: 'ko', value: t.ko }, en: { language: 'en', value: t.en }, ja: { language: 'ja', value: t.ja } },
        claims: {
          P31: claim({ id: typeOf(t) }),
          [t.kind === 'movie' ? 'P577' : 'P580']: claim({ time: `+${y}-${m}-${d}T00:00:00Z` }),
          ...(t.episodes ? { P1113: claim({ amount: `+${t.episodes}`, unit: '1' }) } : {}),
          ...(t.mal ? { P4086: claim(String(t.mal)) } : {}),
          ...(t.tmdb ? { [t.kind === 'movie' ? 'P4947' : 'P4983']: claim(String(t.tmdb)) } : {}),
          ...(t.series ? { P179: claim({ id: t.series }) } : {}),
          ...(t.follows ? { P155: claim({ id: t.follows }) } : {}),
          P144: items(t.basedOn),
          P156: items(all.filter((x) => x.follows === t.wikidata).map((x) => x.wikidata!)),
        },
      };
    }
  }
  return json({ entities, success: 1 });
}
