import { randomUUID } from 'node:crypto';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type {
  AddSearchResult,
  InfoCandidate,
  InfoKind,
  InfoLang,
  InfoProblem,
  InfoProviderId,
  InfoSearchResult,
  InfoState,
  InfoStates,
  InfoSuggestion,
  WorkInfo,
} from '../../types/info.js';
import { INFO_KINDS } from '../../types/info.js';
import type { BookOriginCandidate } from '../../types/index.js';
import { MediaError } from '../errors.js';
import { detectImageType, type FileStore } from '../file-store.js';
import { normalizeSearch } from '../search.js';
import { hasHangul, koreanFromTmdb, koreanFromWikidata, type LabeledItem, type MalWork } from './korean-title.js';
import { mal } from './mal.js';
import { download, yearOf, type InfoDetails, type InfoProvider, type IntegrationDef } from './provider.js';
import { infoRow, toInfo, type InfoRow } from './rows.js';
import { keyOfTarget } from './series-records.js';
import { dropSeries, purgeSeries, SeriesService } from './series.js';
import { serviceLogoUrl, tmdb, watchIn } from './tmdb.js';
import { missesRegion, packWatch, saveWatchRegions, servicesOf, WATCH_REFRESH_DAYS, WatchLogos, watchRegions, type FoundWatch } from './watch.js';
import { findItems, itemsOf, namesOfMal, originsOf, wikidata, type WikidataHit } from './wikidata.js';

// ── 작품 정보 찾기·연결 ──────────────────────────────────────────────────
//
// 사용자가 "찾기"를 눌렀을 때의 제목과, 작품 더하기에서 적은 검색어만 공급자로 보낸다 (별칭은 보내지 않음). 고른 후보의 정보·포스터는 서버에 받아
// media_work_info 에 따로 두고, 사용자가 적은 값(media_works)은 건드리지 않는다.
// 브라우저는 공급자에 직접 연결하지 않는다 — 후보의 작은 포스터도 서버를 거친다.
// 공급자마다 약관이 다르다(각 파일 머리말). 보관 기한은 maintain 이 지키고,
// 받은 정보는 AI 연결·media.library 로 내보내지 말 것 (TMDB 약관이 AI 용도를 금지).

/** 앞에 있는 것이 먼저 (한꺼번에 찾기, 후보 순서) */
const PROVIDERS: Record<InfoProviderId, InfoProvider> = { tmdb, mal, wikidata };
const ORDER: InfoProviderId[] = ['tmdb', 'mal', 'wikidata'];

const DAY = 86_400_000;
const MAX_PER_PROVIDER = 8;
/** 화수까지 받아 볼 TMDB 후보 수, Wikidata 가 알려 준 MAL 번호로 더 받아 볼 수 (하나마다 요청 하나) */
const EXTRA_DETAILS = 5;
const THUMB_CACHE = 200;
/** 볼 수 있는 곳을 한 번에 새로 받는 작품 수 (작품마다 요청 하나) */
const WATCH_BATCH = 1000;

/** Core 연동 서비스 중 여기서 쓰는 부분 (apps/api/src/integrations/service.ts) */
export interface Integrations {
  register(def: IntegrationDef): void;
  unregister(id: string): void;
  call<T>(id: string, fn: (ctx: { key: string | null }) => Promise<T>): Promise<T>;
  status(id: string): Promise<{ state: string }>;
}

export function registerIntegrations(integrations: Integrations): void {
  for (const id of ORDER) integrations.register(PROVIDERS[id].integration);
}
export function unregisterIntegrations(integrations: Integrations): void {
  for (const id of ORDER) integrations.unregister(id);
}

/** 관리자가 멈춤·한도·키 없음 — 요청을 보내지 않음 */
export function isIntegrationBlocked(err: unknown): err is Error & { code: string } {
  return err instanceof Error && err.name === 'IntegrationBlockedError';
}

/** 밖에서 받다가 날 수 있는 오류 — 그 밖은 우리 쪽 잘못이라 그대로 던진다 */
function isExpected(err: unknown): boolean {
  return err instanceof MediaError || isIntegrationBlocked(err);
}

function problemOf(provider: InfoProviderId, err: unknown): InfoProblem {
  if (err instanceof MediaError || isIntegrationBlocked(err)) return { provider, code: err.code, error: err.message };
  throw err;
}

export interface InfoTarget {
  provider: InfoProviderId;
  kind: InfoKind;
  externalId: string;
  lang: InfoLang;
}

/** 보탠 한국어 제목과 그 출처 */
export interface LocalTitle {
  titleLocal: string | null;
  titleLocalFrom: 'tmdb' | 'wikidata' | null;
}
const localTitle = (tmdbTitle: string | null, wikidataTitle: string | null): LocalTitle =>
  tmdbTitle !== null
    ? { titleLocal: tmdbTitle, titleLocalFrom: 'tmdb' }
    : { titleLocal: wikidataTitle, titleLocalFrom: wikidataTitle !== null ? 'wikidata' : null };

export class InfoService {
  private readonly thumbs = new Map<string, Buffer>();
  /** 볼 수 있는 곳의 서비스 로고 */
  readonly logos: WatchLogos;
  /** 시리즈 구성 */
  readonly series: SeriesService;

  constructor(
    private readonly db: DbProvider,
    private readonly files: FileStore | null,
    private readonly integrations: Integrations | null,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.logos = new WatchLogos(
      db,
      files,
      (logoPath) => this.call('tmdb', () => download(tmdb.name, serviceLogoUrl(logoPath))),
      // 로고는 없어도 되므로 저장소가 잠깐 끊긴 것도 넘어간다
      (err) => isExpected(err) || (err instanceof Error && err.name === 'StorageUnavailableError'),
      { refresh: tmdb.refreshDays ?? 0, keep: tmdb.keepDays ?? 0 },
      now,
    );
    this.series = new SeriesService(db, files, { call: (id, fn) => this.call(id, fn), states: () => this.states(), isExpected, now });
  }

  private call<T>(id: InfoProviderId, fn: (key: string) => Promise<T>): Promise<T> {
    if (!this.integrations) throw new MediaError(503, 'INFO_UNAVAILABLE', '이 서버에서는 정보 찾기를 쓸 수 없습니다.');
    return this.integrations.call(id, ({ key }) => fn(key ?? ''));
  }

  async states(): Promise<InfoStates> {
    const one = async (id: InfoProviderId): Promise<InfoState> => {
      if (!this.integrations) return 'unavailable';
      const { state } = await this.integrations.status(id);
      if (state === 'no_key') return 'no_key';
      return state === 'paused' || state === 'limited' || state === 'key_unreadable' ? 'blocked' : 'ready';
    };
    return { tmdb: await one('tmdb'), mal: await one('mal'), wikidata: await one('wikidata') };
  }

  // ── 찾기 ────────────────────────────────────────────────────────────

  /**
   * 켜진 공급자 모두에서 후보를 찾는다. 하나가 실패해도 나머지는 보여 준다(problems).
   * MyAnimeList 는 한국어를 모르므로, 한국어 검색어면 다른 공급자가 준 원제와 Wikidata 의 MAL 번호로 찾고, 한국어 제목은 따로 보탠다(addKorean).
   */
  async search(query: string, kinds: InfoKind[], lang: InfoLang): Promise<InfoSearchResult> {
    const { candidates, problems } = await this.find(query, kinds, lang, true);
    return { candidates, problems };
  }

  /**
   * 작품 더하기: 적는 동안 부르므로 화수까지는 받지 않는다. 이미 연결한 내 작품이 있는 후보에는 그 작품을 붙인다.
   * 검색어가 내 별칭과 같으면 밖으로 보내지 않는다 (force: 사용자가 그래도 찾겠다고 누름).
   */
  async searchToAdd(userId: string, query: string, lang: InfoLang, force: boolean): Promise<AddSearchResult> {
    const states = await this.states();
    if (states.tmdb !== 'ready' && states.mal !== 'ready') return { candidates: [], problems: [], held: 'off' };
    if (!force && (await this.isOwnAlias(userId, query))) return { candidates: [], problems: [], held: 'alias' };
    const { candidates, problems, hits } = await this.find(query, [...INFO_KINDS], lang, false);

    const mine = await this.series.ownWorks(userId);
    // Wikidata 항목 하나에 번호가 하나씩만 있으면 같은 작품 — 다른 공급자의 번호로 연결한 것도 알아본다
    for (const h of hits) {
      if (h.malIds.length > 1) continue;
      const keys = [`wikidata:${h.externalId}`, ...h.malIds.map((id) => `mal:${id}`), ...(h.tmdbId ? [`tmdb:${h.kind}:${h.tmdbId}`] : [])];
      const works = keys.flatMap((key) => mine.get(key) ?? []);
      if (works.length > 0) for (const key of keys) if (!mine.has(key)) mine.set(key, works);
    }
    const workOf = (c: InfoCandidate) => mine.get(keyOfTarget({ provider: c.provider, external_kind: c.kind, external_id: c.externalId }))?.[0] ?? null;
    return { candidates: candidates.map((c) => ({ ...c, workId: workOf(c) })), problems, held: null };
  }

  /**
   * 작품 더하기에서 고른 후보의 전체 화수 — 방영이 끝난 것만 (방영 중·모름·극장판·시즌이 여럿이면 null).
   * 저장하지 않는다: 편집 창에 미리 적어 두고, 사용자가 보고 저장하면 그때 사용자가 적은 값이 된다.
   */
  async finalEpisodes(target: InfoTarget): Promise<number | null> {
    if (target.kind === 'movie' || target.provider === 'wikidata') return null;
    const d = await this.call(target.provider, (key) => PROVIDERS[target.provider].details(key, target.kind, target.externalId, target.lang));
    return d.finalEpisodes ?? null;
  }

  /**
   * 작품 더하기에서 고른 MyAnimeList 후보의 한국어 제목 — 찾을 때 함께 받은 것에 없었던 것만 묻는다.
   * 적는 동안 후보마다 찾으면 느리고 Wikidata 가 요청을 막아서, 고른 뒤에 찾는다. 저장하지 않는다(finalEpisodes 와 같음).
   */
  async koreanTitleOf(target: InfoTarget): Promise<LocalTitle> {
    if (target.provider !== 'mal') return localTitle(null, null);
    return this.koreanTitle(target, await this.call('mal', (key) => mal.details(key, target.kind, target.externalId, target.lang)));
  }

  /** 검색어가 내 작품의 별칭과 같은지 (제목으로도 쓰는 이름이면 아님) */
  private async isOwnAlias(userId: string, query: string): Promise<boolean> {
    const q = normalizeSearch(query);
    const rows = await this.db.query<Record<string, unknown>>('SELECT title_ko, title_ja, title_en, aliases FROM media_works WHERE user_id = $1', [userId]);
    const isTitle = rows.some((r) => [r['title_ko'], r['title_ja'], r['title_en']].some((x) => typeof x === 'string' && normalizeSearch(x) === q));
    return !isTitle && rows.some((r) => (JSON.parse(String(r['aliases'] ?? '[]')) as string[]).some((x) => normalizeSearch(x) === q));
  }

  /** details: 앞쪽 TMDB 시리즈의 화수(후보마다 요청 하나)와, 남은 MyAnimeList 후보의 한국어 제목(요청 둘)까지 — 적는 동안에는 하지 않는다 */
  private async find(query: string, kinds: InfoKind[], lang: InfoLang, details: boolean): Promise<InfoSearchResult & { hits: WikidataHit[] }> {
    const states = await this.states();
    const problems: InfoProblem[] = [];
    const attempt = async <T>(id: InfoProviderId, fn: () => Promise<T[]>): Promise<T[]> => {
      if (states[id] !== 'ready') return [];
      try {
        return await fn();
      } catch (err) {
        problems.push(problemOf(id, err));
        return [];
      }
    };

    const [fromTmdb, fromWikidata] = await Promise.all([
      attempt('tmdb', () => this.searchTmdb(query, kinds, lang, details)),
      attempt('wikidata', () => this.call('wikidata', () => findItems(query, kinds, lang))),
    ]);
    const native = hasHangul(query) ? [...fromWikidata, ...fromTmdb.filter((c) => c.isAnimation)].find((c) => c.originalTitle && !hasHangul(c.originalTitle))?.originalTitle : query;
    const plainMal = await attempt('mal', () => this.searchMal(native ?? null, fromWikidata, kinds, lang));
    const askWikidata = details && lang === 'ko' && states.wikidata === 'ready' && !problems.some((p) => p.provider === 'wikidata');
    const fromMal = await this.addKorean(plainMal, fromTmdb, fromWikidata, askWikidata);

    // 같은 작품이 TMDB·MAL 후보에 있으면 Wikidata 쪽은 뺀다
    const seen = new Set([...fromTmdb, ...fromMal].map((c) => `${c.provider}:${c.externalId}`));
    const rest = fromWikidata.filter((h) => !(h.tmdbId && seen.has(`tmdb:${h.tmdbId}`)) && !h.malIds.some((x) => seen.has(`mal:${x}`)));
    return { candidates: [...fromTmdb, ...fromMal, ...rest.slice(0, MAX_PER_PROVIDER).map(plain)], problems, hits: fromWikidata };
  }

  /** 애니메이션이 먼저, 앞쪽 시리즈는 화수까지 */
  private async searchTmdb(query: string, kinds: InfoKind[], lang: InfoLang, details: boolean): Promise<InfoCandidate[]> {
    const found = (await Promise.all(kinds.map((kind) => this.call('tmdb', (key) => tmdb.search(key, query, kind, lang))))).flat();
    const sorted = [...found.filter((c) => c.isAnimation), ...found.filter((c) => !c.isAnimation)].slice(0, MAX_PER_PROVIDER);
    await Promise.all(
      sorted
        .filter((c) => c.kind === 'tv')
        .slice(0, details ? EXTRA_DETAILS : 0)
        .map(async (c) => {
          try {
            const d = await this.call('tmdb', (key) => tmdb.details(key, c.kind, c.externalId, lang));
            c.seasons = d.seasons;
            c.episodes = d.episodes;
          } catch {
            /* 화수는 없어도 고를 수 있음 */
          }
        }),
    );
    return sorted;
  }

  private async searchMal(query: string | null, hits: WikidataHit[], kinds: InfoKind[], lang: InfoLang): Promise<InfoCandidate[]> {
    const found = query ? (await Promise.all(kinds.map((kind) => this.call('mal', (key) => mal.search(key, query, kind, lang))))).flat() : [];
    const known = new Set(found.map((c) => c.externalId));
    const missing = hits.flatMap((h) => h.malIds.map((id) => ({ id, kind: h.kind }))).filter((x) => !known.has(x.id));
    const extra = await Promise.all(
      missing.slice(0, EXTRA_DETAILS).map(async ({ id, kind }): Promise<InfoCandidate[]> => {
        try {
          const d = await this.call('mal', (key) => mal.details(key, kind, id, lang));
          const { releaseDate, genres: _genres, finalEpisodes: _final, ...rest } = d;
          return [{ ...rest, titleLocal: null, titleLocalFrom: null, format: rest.format ?? null, provider: 'mal', kind, externalId: id, year: releaseDate ? Number(releaseDate.slice(0, 4)) : null, isAnimation: true }];
        } catch {
          return []; // Wikidata 의 번호가 낡았을 수 있음
        }
      }),
    );
    // Wikidata 가 아는 작품이 먼저 (한국어 제목으로 찾은 것)
    const hit = new Set(hits.flatMap((h) => h.malIds));
    const all = [...extra.flat(), ...found];
    return [...all.filter((c) => hit.has(c.externalId)), ...all.filter((c) => !hit.has(c.externalId))].slice(0, MAX_PER_PROVIDER);
  }

  /**
   * MyAnimeList 후보에 한국어 제목을 보탠다: 함께 찾은 TMDB 후보 → 함께 찾은 Wikidata 항목 → 남은 것만 번호로 Wikidata 에 한꺼번에(요청 둘).
   * 못 찾거나 Wikidata 가 답하지 않으면 받은 제목 그대로 둔다.
   */
  private async addKorean(list: InfoCandidate[], fromTmdb: InfoCandidate[], hits: WikidataHit[], askWikidata: boolean): Promise<InfoCandidate[]> {
    const named = hits.map((h): LabeledItem => ({ ko: h.title, ja: h.originalTitle, malIds: h.malIds }));
    const fill = (c: InfoCandidate, items: LabeledItem[]): InfoCandidate => {
      const work = malWork(c);
      // 영화는 Wikidata 항목 하나에 두 번호가 함께 있으면 같은 작품
      const pair = hits.find((h) => h.kind === 'movie' && h.malIds.length === 1 && h.malIds[0] === c.externalId);
      const twin = pair && fromTmdb.find((x) => x.kind === 'movie' && x.externalId === pair.tmdbId && hasHangul(x.title));
      return { ...c, ...localTitle(twin?.title ?? koreanFromTmdb(work, fromTmdb), koreanFromWikidata(work, items)) };
    };
    const first = list.map((c) => fill(c, named));
    const missing = first.filter((c) => c.titleLocal === null).map((c) => c.externalId);
    if (!askWikidata || missing.length === 0) return first;
    const more = await this.call('wikidata', () => namesOfMal(missing)).catch((err: unknown) => {
      if (!isExpected(err)) throw err;
      return [];
    });
    return first.map((c) => (c.titleLocal === null ? fill(c, more) : c));
  }

  /** 후보의 작은 포스터 (메모리에만 잠깐 둠) */
  async thumb(id: InfoProviderId, poster: string): Promise<{ data: Buffer; mime: string }> {
    const provider = PROVIDERS[id];
    if (!provider.isPoster(poster)) throw new MediaError(404, 'INFO_NOT_FOUND', '포스터가 없습니다.');
    const cacheKey = `${id}:${poster}`;
    let data = this.thumbs.get(cacheKey);
    if (!data) {
      data = await this.call(id, () => download(provider.name, provider.posterUrl(poster, 'small')));
      if (this.thumbs.size >= THUMB_CACHE) this.thumbs.delete(this.thumbs.keys().next().value!);
      this.thumbs.set(cacheKey, data);
    }
    const type = detectImageType(data);
    if (!type) throw new MediaError(502, 'INFO_UNAVAILABLE', '포스터를 읽지 못했습니다.');
    return { data, mime: type.mime };
  }

  /**
   * 여러 작품을 한꺼번에 — 저장하지 않고 제안만 한다.
   * 확실한 것(certain): 종류가 맞고, 애니메이션이고, 제목이 똑같은 후보가 한 공급자에 딱 하나. 나머지는 사용자가 직접 고른다.
   */
  async suggest(userId: string, workIds: string[], lang: InfoLang): Promise<InfoSuggestion[]> {
    const states = await this.states();
    const ready = ORDER.filter((id) => states[id] === 'ready');
    if (ready.length === 0) throw new MediaError(503, 'INFO_UNAVAILABLE', '쓸 수 있는 공급자가 없습니다. 관리자가 키를 넣어야 합니다.');
    const out: InfoSuggestion[] = [];
    for (const workId of workIds) {
      const w = (await this.db.query<Record<string, unknown>>('SELECT * FROM media_works WHERE id = $1 AND user_id = $2', [workId, userId]))[0];
      if (!w) continue;
      if (await infoRow(this.db, userId, workId)) out.push({ workId, result: 'linked', candidate: null });
      else out.push({ workId, ...(await this.suggestOne(w, ready, lang)) });
    }
    return out;
  }

  private async suggestOne(w: Record<string, unknown>, ready: InfoProviderId[], lang: InfoLang): Promise<Omit<InfoSuggestion, 'workId'>> {
    const titles = [w['title_ko'], w['title_ja'], w['title_en']].filter((x): x is string => typeof x === 'string' && x !== '');
    const mine = new Set([...titles, ...(JSON.parse(String(w['aliases'] ?? '[]')) as string[])].map(normalizeSearch).filter((x) => x !== ''));
    const kind: InfoKind = w['kind'] === 'movie' ? 'movie' : 'tv';
    let any = false;
    let answered = false;
    let failure: unknown = null;
    for (const id of ready) {
      const queries = id === 'mal' ? titles.filter((x) => !hasHangul(x)) : titles;
      try {
        let found: InfoCandidate[] = [];
        for (const q of queries) {
          found = await this.call(id, (key) => PROVIDERS[id].search(key, q, kind, lang));
          if (found.length > 0) break;
        }
        answered = true;
        any ||= found.length > 0;
        const same = found.filter((c) => c.isAnimation && [c.title, c.originalTitle].some((x) => x !== null && mine.has(normalizeSearch(x))));
        if (same.length === 1) return { result: 'certain', candidate: plain(same[0]!) };
        if (same.length > 1) return { result: 'ambiguous', candidate: null };
      } catch (err) {
        problemOf(id, err); // 알 수 없는 오류면 여기서 던짐
        failure = err;
      }
    }
    if (!answered && failure) throw failure;
    return { result: any ? 'ambiguous' : 'none', candidate: null };
  }

  // ── 연결 ────────────────────────────────────────────────────────────

  /** 고른 후보의 정보와 포스터를 받아 연결한다 (이미 있으면 바꿈). 포스터만 못 받았으면 정보는 저장한다. */
  async link(userId: string, workId: string, target: InfoTarget): Promise<WorkInfo | null> {
    const work = await this.db.query('SELECT id FROM media_works WHERE id = $1 AND user_id = $2', [workId, userId]);
    return work.length > 0 ? this.fetchAndSave(userId, workId, target, false) : null;
  }

  /** 다시 받기 */
  async refresh(userId: string, workId: string): Promise<WorkInfo | null> {
    const row = await infoRow(this.db, userId, workId);
    return row ? this.fetchAndSave(userId, workId, targetOf(row), true) : null;
  }

  /** 연결 끊기 — 받은 정보와 받은 포스터만 지운다 */
  async unlink(userId: string, workId: string): Promise<boolean> {
    const row = await infoRow(this.db, userId, workId);
    if (!row) return false;
    const refs = await this.db.transaction(async (tx) => {
      await tx.query('DELETE FROM media_work_info WHERE id = $1', [String(row['id'])]);
      return dropSeries(tx, workId);
    });
    await this.removeFile(row['poster_ref']);
    await this.series.removeFiles(refs);
    return true;
  }

  // ── 원작 도서 후보 ─────────────────────────────────────────────────────

  /** 연결한 애니의 "원작"(Wikidata). 저장하지 않는다 — 사용자가 고른 것만 도서에 적는다. 연결이 없으면 null */
  async origins(userId: string, workId: string): Promise<BookOriginCandidate[] | null> {
    const row = await infoRow(this.db, userId, workId);
    if (!row) return null;
    const { provider, kind, externalId, lang } = targetOf(row);
    return this.call('wikidata', async () => originsOf(await itemsOf(provider, kind, externalId), lang));
  }

  private async removeFile(ref: unknown): Promise<void> {
    if (typeof ref === 'string' && this.files?.isManagedRef(ref)) await this.files.remove(ref).catch(() => undefined);
  }

  private async fetchDetails(target: InfoTarget): Promise<InfoDetails & LocalTitle> {
    const d = await this.call(target.provider, (key) => PROVIDERS[target.provider].details(key, target.kind, target.externalId, target.lang));
    return { ...d, ...(target.provider === 'mal' ? await this.koreanTitle(target, d) : localTitle(null, null)) };
  }

  /** 연결할 MyAnimeList 작품의 한국어 제목: TMDB(원제로 찾음) → Wikidata(번호로 찾음). 없어도 되므로 답하지 않으면 다음으로 넘어간다 */
  private async koreanTitle(target: InfoTarget, d: InfoDetails): Promise<LocalTitle> {
    const states = await this.states();
    const work: MalWork = { malId: target.externalId, kind: target.kind, originalTitle: d.originalTitle, year: yearOf(d.releaseDate) };
    const skip = (err: unknown): null => {
      if (!isExpected(err)) throw err;
      return null;
    };
    const { originalTitle } = work;
    if (states.tmdb === 'ready' && originalTitle !== null) {
      const found = await this.call('tmdb', (key) => tmdb.search(key, originalTitle, target.kind, 'ko')).catch(skip);
      const title = found && koreanFromTmdb(work, found);
      if (title) return localTitle(title, null);
    }
    const items = states.wikidata === 'ready' ? await this.call('wikidata', () => namesOfMal([target.externalId])).catch(skip) : null;
    return localTitle(null, items && koreanFromWikidata(work, items));
  }

  /** 포스터를 받아 저장소에 넣고 ref 를 준다 */
  private async savePoster(target: InfoTarget, poster: string): Promise<string | null> {
    if (!this.files) return null;
    const provider = PROVIDERS[target.provider];
    const data = await this.call(target.provider, () => download(provider.name, provider.posterUrl(poster, 'large')));
    const type = detectImageType(data);
    if (!type) return null;
    const name = `${target.provider}-${target.kind}-${target.externalId}.${type.ext}`;
    return (await this.files.put('media', 'poster', { data, originalName: name, contentType: type.mime })).ref;
  }

  /** again: 다시 받기 — 받는 사이에 끊었거나 다른 것으로 바꿨으면 저장하지 않고, 포스터나 볼 수 있는 곳을 못 받으면 앞서 받은 것을 그대로 둔다 */
  private async fetchAndSave(userId: string, workId: string, target: InfoTarget, again: boolean): Promise<WorkInfo | null> {
    const d = await this.fetchDetails(target);
    let watch: FoundWatch | null = null;
    if (target.provider === 'tmdb') {
      try {
        const regions = await watchRegions(this.db, userId);
        watch = await this.call('tmdb', (key) => watchIn(key, target.kind, target.externalId, regions));
      } catch (err) {
        if (again || !isExpected(err)) throw err;
      }
    }
    let posterRef: string | null = null;
    if (d.poster) {
      try {
        posterRef = await this.savePoster(target, d.poster);
      } catch (err) {
        if (again || !isExpected(err)) throw err;
      }
    }

    const at = this.now().toISOString();
    let oldRef: unknown = null;
    let oldSeries: string[] = [];
    let saved = false;
    try {
      saved = await this.db.transaction(async (tx) => {
        const work = await tx.query('SELECT id FROM media_works WHERE id = $1 AND user_id = $2', [workId, userId]);
        const old = await infoRow(tx, userId, workId);
        if (work.length === 0 || (again && !(old && sameTarget(targetOf(old), target)))) return false;
        if (old) await tx.query('DELETE FROM media_work_info WHERE id = $1', [String(old['id'])]);
        await tx.query(
          `INSERT INTO media_work_info (id, user_id, work_id, provider, external_kind, external_id, lang, title, title_local, title_local_from, original_title, overview,
             release_date, seasons, episodes, genres, poster_ref, watch, watch_fetched_at, fetched_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $20)`,
          [
            randomUUID(), userId, workId, target.provider, target.kind, target.externalId, target.lang, d.title, d.titleLocal, d.titleLocalFrom, d.originalTitle, d.overview,
            d.releaseDate, d.seasons, d.episodes, JSON.stringify(d.genres), posterRef, watch && packWatch(watch), watch && at, at,
          ],
        );
        oldRef = old?.['poster_ref'] ?? null;
        // 다른 작품으로 바꾸면 앞 작품의 시리즈 구성은 지운다
        if (old && !sameTarget(targetOf(old), target)) oldSeries = await dropSeries(tx, workId);
        return true;
      });
    } finally {
      if (!saved) await this.removeFile(posterRef); // 표에 못 적었으면 방금 쓴 파일을 남기지 않음
    }
    if (!saved) return null;
    await this.removeFile(oldRef);
    await this.series.removeFiles(oldSeries);
    if (watch) await this.logos.ensure(servicesOf(watch));
    const row = await infoRow(this.db, userId, workId);
    return row ? toInfo(this.db, row) : null;
  }

  // ── 보관 기간 (하루 한 번) ──────────────────────────────────────────────

  /** 오래된 정보를 다시 받고, 보관 기한이 지났거나 공급자에서 없어진 것은 내용과 포스터를 지운다 */
  async maintain(): Promise<{ refreshed: number; watched: number; expired: number }> {
    const before = (days: number) => new Date(this.now().getTime() - days * DAY).toISOString();
    let refreshed = 0;
    let expired = 0;
    for (const id of ORDER) {
      const { refreshDays, keepDays, dropWhenGone } = PROVIDERS[id];
      if (refreshDays !== null) {
        const due = await this.db.query<InfoRow>(
          'SELECT * FROM media_work_info WHERE provider = $1 AND title IS NOT NULL AND fetched_at < $2 ORDER BY fetched_at LIMIT 200',
          [id, before(refreshDays)],
        );
        for (const row of due) {
          try {
            if (await this.fetchAndSave(String(row['user_id']), String(row['work_id']), targetOf(row), true)) refreshed++;
          } catch (err) {
            // 이 작품만 없어졌으면 다음 것으로, 그 밖(멈춤·키·연결)은 내일 다시
            if (!(err instanceof MediaError && err.code === 'INFO_NOT_FOUND')) break;
            if (dropWhenGone) {
              await this.clear(row);
              expired++;
            }
          }
        }
      }
      if (keepDays !== null) {
        const old = await this.db.query<InfoRow>(
          'SELECT id, work_id, poster_ref FROM media_work_info WHERE provider = $1 AND title IS NOT NULL AND fetched_at < $2',
          [id, before(keepDays)],
        );
        for (const row of old) await this.clear(row);
        expired += old.length;
      }
    }
    // 다른 공급자에 연결한 작품에 보탠 TMDB 제목도 TMDB 의 기한을 지킨다 (그 공급자를 오래 다시 받지 못한 때)
    await this.db.query("UPDATE media_work_info SET title_local = NULL, title_local_from = NULL WHERE title_local_from = 'tmdb' AND fetched_at < $1", [
      before(tmdb.keepDays ?? 0),
    ]);
    const watched = await this.refreshWatch();
    await this.logos.maintain();
    await this.series.maintain();
    return { refreshed, watched, expired };
  }

  watchRegions(userId: string): Promise<string[]> {
    return watchRegions(this.db, userId);
  }

  /** 받을 나라를 바꾼다 — 새로 고른 나라가 빠진 작품은 뒤에서 바로 새로 받는다 (답은 기다리지 않음) */
  async setWatchRegions(userId: string, regions: string[]): Promise<string[]> {
    await saveWatchRegions(this.db, userId, regions);
    void this.refreshWatch().catch(() => undefined); // 못 받은 것은 하루 한 번의 갱신이 다시 받는다
    return regions;
  }

  private watching: Promise<number> = Promise.resolve(0);

  /** 볼 수 있는 곳만 새로 받는다 — 한 번에 하나씩 (나라를 바꾼 때와 하루 한 번의 갱신이 겹치지 않게) */
  private refreshWatch(): Promise<number> {
    this.watching = this.watching.catch(() => 0).then(() => this.receiveWatch());
    return this.watching;
  }

  /** 오래된 것, 아직 못 받은 것, 고른 나라가 빠진 것. 작품 정보와 그 보관 기한(fetched_at)은 그대로 둔다 */
  private async receiveWatch(): Promise<number> {
    const rows = await this.db.query<InfoRow>(
      "SELECT * FROM media_work_info WHERE provider = 'tmdb' AND title IS NOT NULL ORDER BY COALESCE(watch_fetched_at, fetched_at), id",
    );
    const regions = new Map<string, string[]>();
    for (const userId of new Set(rows.map((r) => String(r['user_id'])))) regions.set(userId, await watchRegions(this.db, userId));
    const oldest = this.now().getTime() - WATCH_REFRESH_DAYS * DAY;
    const isOld = (at: unknown) => at == null || new Date(at as string | Date).getTime() < oldest;
    const due = rows.filter((r) => isOld(r['watch_fetched_at']) || missesRegion(r['watch'], regions.get(String(r['user_id']))!)).slice(0, WATCH_BATCH);
    let watched = 0;
    for (const row of due) {
      const { kind, externalId } = targetOf(row);
      try {
        const watch = await this.call('tmdb', (key) => watchIn(key, kind, externalId, regions.get(String(row['user_id']))!));
        // 받는 사이에 연결을 바꾸거나 끊었으면 그 행이 없어 아무것도 고치지 않는다
        await this.db.query('UPDATE media_work_info SET watch = $1, watch_fetched_at = $2 WHERE id = $3', [packWatch(watch), this.now().toISOString(), String(row['id'])]);
        await this.logos.ensure(servicesOf(watch));
        watched++;
      } catch (err) {
        if (!(err instanceof MediaError && err.code === 'INFO_NOT_FOUND')) break; // 멈춤·키·연결 문제면 내일 다시
      }
    }
    return watched;
  }

  private async clear(row: InfoRow): Promise<void> {
    await this.db.query(
      `UPDATE media_work_info SET title = NULL, title_local = NULL, title_local_from = NULL, original_title = NULL, overview = NULL, release_date = NULL, seasons = NULL,
         episodes = NULL, genres = '[]', poster_ref = NULL, watch = NULL, watch_fetched_at = NULL WHERE id = $1`,
      [String(row['id'])],
    );
    await this.removeFile(row['poster_ref']);
    await this.series.removeFiles(await purgeSeries(this.db, String(row['work_id'])));
  }

  /** 저장소 이동·백업이 쓰는 받은 포스터 목록 */
  async listPosterRefs(): Promise<string[]> {
    const rows = await this.db.query<{ poster_ref: string }>('SELECT poster_ref FROM media_work_info WHERE poster_ref IS NOT NULL');
    return [...rows.map((r) => String(r.poster_ref)), ...(await this.series.listPosterRefs())];
  }
}

function targetOf(row: InfoRow): InfoTarget {
  return {
    provider: String(row['provider']) as InfoProviderId,
    kind: String(row['external_kind']) as InfoKind,
    externalId: String(row['external_id']),
    lang: String(row['lang']) as InfoLang,
  };
}

const malWork = (c: InfoCandidate): MalWork => ({ malId: c.externalId, kind: c.kind, originalTitle: c.originalTitle, year: c.year });

const sameTarget = (a: InfoTarget, b: InfoTarget): boolean => a.provider === b.provider && a.kind === b.kind && a.externalId === b.externalId;

/** Wikidata 후보에만 있는 칸을 뺀 모양 */
function plain(c: InfoCandidate): InfoCandidate {
  const { provider, kind, format, externalId, title, titleLocal, titleLocalFrom, originalTitle, year, overview, isAnimation, poster, seasons, episodes } = c;
  return { provider, kind, format, externalId, title, titleLocal, titleLocalFrom, originalTitle, year, overview, isAnimation, poster, seasons, episodes };
}
