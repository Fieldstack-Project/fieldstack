import { badAnswer, count, date, record, records, requestJson, text, yearOf, type InfoProvider, type Json } from './provider.js';
import { MediaError } from '../errors.js';
import type { SeriesRelation, SeriesType } from '../../types/series.js';
import type { FoundItem } from './series.js';

// ── MyAnimeList 공식 API v2 (https://myanimelist.net/apiconfig/references/api/v2) — 원제·애니 정보·포스터 ──
//
// 약관(https://myanimelist.net/static/apiagreement.html)에서 지키는 것:
//   - 비상업용, 설치한 사람이 자기 클라이언트 ID를 씀(남과 나누지 않음)
//   - 사용자가 쓴 글은 서버에 두지 않음(3(c)) → 줄거리(synopsis)는 받지 않는다 (MAL 사용자가 쓴 글)
//   - 받은 내용을 고치거나 번역하지 않음(3(a)(xii)) → 받은 그대로, 한국어 제목은 Wikidata 것을 따로 보여 줌 (korean-title.ts)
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
const TYPES: Record<string, SeriesType> = { tv: 'tv', movie: 'movie', ova: 'ova', ona: 'ona', special: 'special', tv_special: 'special' };
const formatOf = (r: Json): SeriesType | null => TYPES[String(r['media_type'])] ?? null;

export const mal: InfoProvider = {
  id: 'mal',
  name: NAME,
  integration: {
    id: 'mal',
    name: 'MyAnimeList 작품 정보',
    description:
      '미디어 기록의 원제·애니 정보·포스터. MyAnimeList에서 등록한 앱의 클라이언트 ID를 넣으면 켜집니다. 비상업용이어야 하고, "정보 찾기"를 누를 때 작품 제목이, 작품을 추가할 때 검색어가 MyAnimeList로 전송됩니다. 한국어 제목은 "MyAnimeList 한국어 제목 (Wikidata)"에서 켜고 끕니다.',
    usedBy: '미디어 기록 — 정보 찾기, 시리즈 구성, 받은 정보 갱신(30일마다)',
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
        format: formatOf(r),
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
    const r = await get(key, `/anime/${externalId}`, { fields: `${LIST_FIELDS},genres,status` });
    const title = text(r['title'], 300);
    if (!title) throw badAnswer(NAME);
    return {
      title,
      format: formatOf(r),
      originalTitle: text(record(r['alternative_titles'])['ja'], 300),
      overview: null,
      releaseDate: date(r['start_date']),
      seasons: null,
      episodes: isMovie(r) ? null : count(r['num_episodes']),
      finalEpisodes: !isMovie(r) && r['status'] === 'finished_airing' ? count(r['num_episodes']) : null, // 번호 하나가 시즌 하나
      genres: records(r['genres']).flatMap((g) => text(g['name'], 60) ?? []),
      poster: poster(r['main_picture'], 'large') ?? poster(r['main_picture'], 'medium'),
    };
  },

  isPoster: (p) => POSTER.test(p),
  posterUrl: (p) => `https://cdn.myanimelist.net/${p}`,
};

// ── 시리즈 구성 (related_anime 을 따라감) ─────────────────────────────────
//
// 관련 작품의 답에는 번호·제목·그림만 있어 연도·화수는 작품마다 요청 하나가 든다 → 요청 수와 깊이를 묶어 둔다.

const MAX_REQUESTS = 15;
const MAX_DEPTH = 6;
const AT_ONCE = 3;

/** 따라가는 관계 — 여기 없는 것(캐릭터만 같음 등)은 시리즈로 치지 않는다 */
const RELATIONS: Record<string, { relation: SeriesRelation; follow: boolean }> = {
  prequel: { relation: 'prequel', follow: true },
  sequel: { relation: 'sequel', follow: true },
  parent_story: { relation: 'parent', follow: true },
  full_story: { relation: 'parent', follow: true },
  side_story: { relation: 'side_story', follow: true },
  spin_off: { relation: 'spin_off', follow: false },
  summary: { relation: 'summary', follow: false },
  alternative_version: { relation: 'alternative', follow: false },
  alternative_setting: { relation: 'alternative', follow: false },
};
const NOT_SERIES = new Set(['music', 'cm', 'pv']);

interface Step {
  id: string;
  relation: SeriesRelation | null;
  /** 이 관계의 다음 작품까지 찾아갈지 */
  follow: boolean;
  /** 관련 작품 목록에서 본 값 (요청이 모자라면 이것만 보인다) */
  seen: Json | null;
}

/** 연결한 작품(roots)에서 이어지는 작품들. 처음 것을 못 받으면 오류, 나머지는 못 받아도 넘어간다 */
export async function malSeries(call: <T>(fn: (key: string) => Promise<T>) => Promise<T>, roots: string[]): Promise<FoundItem[]> {
  const out: FoundItem[] = [];
  const known = new Set(roots);
  let level: Step[] = roots.map((id) => ({ id, relation: null, follow: true, seen: null }));
  let left = MAX_REQUESTS;
  for (let depth = 0; level.length > 0; depth++) {
    const next: Step[] = [];
    for (let i = 0; i < level.length; i += AT_ONCE) {
      const answers = await Promise.all(
        level.slice(i, i + AT_ONCE).map(async (step) => {
          if (left <= 0) return { step, r: null };
          left--;
          try {
            return { step, r: await call((key) => get(key, `/anime/${step.id}`, { fields: `${LIST_FIELDS},related_anime` })) };
          } catch (err) {
            if (depth === 0 || !(err instanceof MediaError)) throw err;
            return { step, r: null };
          }
        }),
      );
      for (const { step, r } of answers) {
        const item = seriesItem(step, r ?? step.seen);
        if (!item) continue;
        out.push(item);
        if (!r || !step.follow || depth >= MAX_DEPTH) continue;
        for (const related of records(r['related_anime'])) {
          const rule = RELATIONS[String(related['relation_type'])];
          const node = record(related['node']);
          const id = count(node['id']);
          if (!rule || id === null || known.has(String(id))) continue;
          known.add(String(id));
          // 외전의 속편도 외전으로, 전편의 속편은 날짜로 가린다(아래)
          const relation = step.relation && step.relation !== 'prequel' && step.relation !== 'sequel' && step.relation !== 'parent' ? step.relation : rule.relation;
          next.push({ id: String(id), relation, follow: rule.follow, seen: node });
        }
      }
    }
    level = next;
  }
  // 전편·속편은 연결한 작품의 방영일에서 본 것으로 (전편의 속편이 실제로는 속편일 수 있음)
  const start = out.find((x) => x.externalId === roots[0])?.releaseDate ?? null;
  return out.map((x) =>
    start && x.releaseDate && (x.relation === 'prequel' || x.relation === 'sequel') ? { ...x, relation: x.releaseDate < start ? 'prequel' : 'sequel' } : x,
  );
}

function seriesItem(step: Step, r: Json | null): FoundItem | null {
  const title = r && text(r['title'], 300);
  if (!title || NOT_SERIES.has(String(r['media_type']))) return null;
  return {
    externalId: step.id,
    type: formatOf(r) ?? 'other',
    relation: step.relation,
    title,
    titleLocal: null,
    originalTitle: text(record(r['alternative_titles'])['ja'], 300),
    releaseDate: date(r['start_date']),
    episodes: isMovie(r) ? null : count(r['num_episodes']),
    poster: poster(r['main_picture'], 'large') ?? poster(r['main_picture'], 'medium'),
    sameAs: [],
  };
}

/** 사용자가 더한 작품 하나 (이어지는 작품은 따라가지 않음) */
export async function malItem(key: string, id: string): Promise<FoundItem> {
  const item = seriesItem({ id, relation: null, follow: false, seen: null }, await get(key, `/anime/${id}`, { fields: LIST_FIELDS }));
  if (!item) throw badAnswer(NAME);
  return item;
}
