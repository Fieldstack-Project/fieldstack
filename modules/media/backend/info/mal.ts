import { badAnswer, count, date, record, records, requestJson, text, yearOf, type InfoProvider, type Json } from './provider.js';
import { MediaError } from '../errors.js';

// ── MyAnimeList 공식 API v2 (https://myanimelist.net/apiconfig/references/api/v2) — 원제·애니 정보·포스터 ──
//
// 약관(https://myanimelist.net/static/apiagreement.html)에서 지키는 것:
//   - 비상업용, 설치한 사람이 자기 클라이언트 ID를 씀(남과 나누지 않음)
//   - 사용자가 쓴 글은 서버에 두지 않음(3(c)) → 줄거리(synopsis)는 받지 않는다 (MAL 사용자가 쓴 글)
//   - 받은 내용을 고치거나 번역하지 않음(3(a)(xii)) → 받은 그대로, 한국어 제목은 Wikidata 것을 따로 보여 줌
//   - MAL 에서 지워지거나 바뀌면 따라감(3(e)) → 30일마다 다시 받고, 없어졌으면 바로 지움
//   - 출처로 이름만 적음, 로고는 쓰지 않음(17)
// 한국어 제목으로는 찾지 못한다 — 부르는 쪽이 원제(일본어)나 MAL 번호로 찾는다.

const NAME = 'MyAnimeList';
const API = 'https://api.myanimelist.net/v2';
const LIST_FIELDS = 'id,title,main_picture,alternative_titles,start_date,num_episodes,media_type';
const POSTER = /^images\/anime\/[0-9]{1,8}\/[0-9]{1,10}[a-z]?\.(jpg|jpeg|png|webp)$/;

const get = (key: string, path: string, params: Record<string, string>): Promise<Json> =>
  requestJson(NAME, `${API}${path}?${new URLSearchParams(params)}`, { 'X-MAL-CLIENT-ID': key });

/** 그림 주소에서 경로만 (서버 이름은 고정) */
function poster(picture: unknown, size: 'medium' | 'large'): string | null {
  const url = record(picture)[size];
  if (typeof url !== 'string') return null;
  const path = url.replace(/^https?:\/\/[^/]+\//, '').replace(/\?.*$/, '');
  return POSTER.test(path) ? path : null;
}

const isMovie = (r: Json): boolean => r['media_type'] === 'movie';

export const mal: InfoProvider = {
  id: 'mal',
  name: NAME,
  integration: {
    id: 'mal',
    name: 'MyAnimeList 작품 정보',
    description:
      '미디어 기록의 원제·애니 정보·포스터. MyAnimeList에서 등록한 앱의 클라이언트 ID를 넣으면 켜집니다. 비상업용이어야 하고, "정보 찾기"를 누를 때 작품 제목이 MyAnimeList로 전송됩니다.',
    usedBy: '미디어 기록 — 정보 찾기, 받은 정보 갱신(30일마다)',
    homepage: 'https://myanimelist.net/apiconfig',
    keyMode: 'required',
    check: async ({ key }) => void (await get(key ?? '', '/anime/1', { fields: 'id' })),
  },
  refreshDays: 30,
  keepDays: null,
  dropWhenGone: true,

  async search(key, query, kind) {
    let body: Json;
    try {
      body = await get(key, '/anime', { q: query.slice(0, 64), limit: '10', fields: LIST_FIELDS });
    } catch (err) {
      if (err instanceof MediaError && err.code === 'INFO_BAD_QUERY') return []; // 너무 짧은 검색어 등
      throw err;
    }
    return records(body['data']).flatMap((item) => {
      const r = record(item['node']);
      const title = text(r['title'], 300);
      const id = count(r['id']);
      if (!title || id === null || isMovie(r) !== (kind === 'movie')) return [];
      return {
        provider: 'mal' as const,
        kind,
        externalId: String(id),
        title,
        titleLocal: null,
        originalTitle: text(record(r['alternative_titles'])['ja'], 300),
        year: yearOf(date(r['start_date'])),
        overview: null,
        isAnimation: true,
        poster: poster(r['main_picture'], 'medium'),
        seasons: null,
        episodes: isMovie(r) ? null : count(r['num_episodes']),
      };
    });
  },

  async details(key, _kind, externalId) {
    const r = await get(key, `/anime/${externalId}`, { fields: `${LIST_FIELDS},genres` });
    const title = text(r['title'], 300);
    if (!title) throw badAnswer(NAME);
    return {
      title,
      titleLocal: null,
      originalTitle: text(record(r['alternative_titles'])['ja'], 300),
      overview: null,
      releaseDate: date(r['start_date']),
      seasons: null,
      episodes: isMovie(r) ? null : count(r['num_episodes']),
      genres: records(r['genres']).flatMap((g) => text(g['name'], 60) ?? []),
      poster: poster(r['main_picture'], 'large') ?? poster(r['main_picture'], 'medium'),
    };
  },

  isPoster: (p) => POSTER.test(p),
  posterUrl: (p) => `https://cdn.myanimelist.net/${p}`,
};
