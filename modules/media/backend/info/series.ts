import { randomUUID } from 'node:crypto';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { InfoKind, InfoLang, InfoProblem, InfoProviderId, InfoStates } from '../../types/info.js';
import { MAX_ADDED, seriesKeyOf, type SeriesRelation, type SeriesType, type WorkSeries } from '../../types/series.js';
import { MediaError } from '../errors.js';
import { detectImageType, type FileStore } from '../file-store.js';
import { mal, malItem, malSeries } from './mal.js';
import { download, type InfoProvider, type Json } from './provider.js';
import { infoRow, type InfoRow } from './rows.js';
import type { MergedItem } from './series-merge.js';
import { dropPairsOf, keyOfTarget, readItems, setPair, sync, syncPairs } from './series-records.js';
import { tmdb, tmdbItem, tmdbSeries, type TmdbRoot } from './tmdb.js';
import { idsOf, itemsOf, malRootsOf, relatedItems, tmdbMoviesOf, wikidata, wikidataSeries, withMalIds, type Related } from './wikidata.js';

// ── 시리즈 구성 (시즌·속편·전편·극장판·외전) ─────────────────────────────────
//
// 연결한 작품에서 시작해 공급자마다 이어지는 작품을 받아 둔다: Wikidata(시리즈·같은 원작·앞뒤 작품), MAL related_anime, TMDB 시즌·컬렉션.
// TMDB 는 TV 와 극장판을 잇지 않으므로 Wikidata 가 알려 준 극장판의 TMDB 번호로 받는다. 그래도 빠진 것은 사용자가 더한다(media_series_added).
// 사용자의 기록(항목·화수)은 건드리지 않고 짝만 적으며(series-records.ts), 밖으로는 번호만 보낸다(제목은 보내지 않음).
// 공급자마다 따로 두고 따로 지킨다: 한 곳이 실패하면 그곳의 앞서 받은 것을 그대로 쓰고, 보관 기한도 공급자마다.

export interface FoundItem {
  externalId: string;
  type: SeriesType;
  relation: SeriesRelation | null;
  title: string;
  titleLocal: string | null;
  originalTitle: string | null;
  releaseDate: string | null;
  episodes: number | null;
  poster: string | null;
  sameAs: string[];
}

const PROVIDERS: Record<InfoProviderId, InfoProvider> = { tmdb, mal, wikidata };
const DAY = 86_400_000;
const MAX_ITEMS = 40;
const POSTERS_AT_ONCE = 4;
/** 하루 한 번의 갱신에서 공급자마다 다시 받는 작품 수 (MAL 은 작품마다 요청이 여럿) */
const REFRESH_BATCH = 50;

interface Deps {
  call<T>(id: InfoProviderId, fn: (key: string) => Promise<T>): Promise<T>;
  states(): Promise<InfoStates>;
  /** 밖에서 받다가 날 수 있는 오류인지 */
  isExpected(err: unknown): boolean;
  now(): Date;
}

/** 더한 작품 하나를 가리키는 것 */
export interface AddedTarget {
  provider: 'tmdb' | 'mal';
  kind: InfoKind;
  externalId: string;
}
/** 그 작품이 media_series_items 에서 갖는 external_id */
const itemIdOf = (a: AddedTarget): string => (a.provider === 'tmdb' ? `${a.kind}:${a.externalId}` : a.externalId);

/** 작품의 시리즈 구성과 짝·더한 작품을 표에서 지우고 포스터 ref 를 준다 (연결을 바꾸거나 끊거나 작품을 지울 때, 트랜잭션 안에서). 시청 기록은 그대로 */
export async function dropSeries(db: DbProvider, workId: string): Promise<string[]> {
  await db.query('DELETE FROM media_series_pairs WHERE work_id = $1', [workId]);
  await db.query('DELETE FROM media_series_added WHERE work_id = $1', [workId]);
  return purgeSeries(db, workId);
}

/** 받은 내용만 지운다 (보관 기한이 지났을 때) — 짝과 더한 작품은 번호뿐이라 남겨 두고, 다시 받으면 이어진다 */
export async function purgeSeries(db: DbProvider, workId: string): Promise<string[]> {
  const rows = await db.query<{ poster_ref: string | null }>('SELECT poster_ref FROM media_series_items WHERE work_id = $1', [workId]);
  await db.query('DELETE FROM media_series_items WHERE work_id = $1', [workId]);
  await db.query('DELETE FROM media_series WHERE work_id = $1', [workId]);
  await db.query('UPDATE media_series_pairs SET episodes = NULL WHERE work_id = $1', [workId]);
  return rows.flatMap((r) => r.poster_ref ?? []);
}

export class SeriesService {
  /** 같은 작품을 동시에 두 번 받지 않게 */
  private readonly busy = new Map<string, Promise<WorkSeries | null>>();

  constructor(
    private readonly db: DbProvider,
    private readonly files: FileStore | null,
    private readonly deps: Deps,
  ) {}

  /** 연결한 작품이 없으면 null */
  async get(userId: string, workId: string, problems: InfoProblem[] = []): Promise<WorkSeries | null> {
    const info = await infoRow(this.db, userId, workId);
    // 받는 중이면 아직 일부만 있으므로 저절로 잇지 않는다
    return info && this.read(info, problems, !this.busy.has(workId));
  }

  private async read(info: InfoRow, problems: InfoProblem[], auto: boolean): Promise<WorkSeries> {
    const [userId, workId] = [String(info['user_id']), String(info['work_id'])];
    const states = await this.db.query<{ fetched_at: unknown }>('SELECT fetched_at FROM media_series WHERE work_id = $1', [workId]);
    const merged = await readItems(this.db, info);
    const pairs = await sync(this.db, info, merged, auto);
    const mine = await this.ownWorks(userId, workId);
    const added = new Set((await this.addedTo(workId)).map((a) => `${a.provider}:${itemIdOf(a)}`));
    return {
      fetchedAt: states.length > 0 ? new Date(Math.min(...states.map((s) => new Date(s.fetched_at as string | Date).getTime()))).toISOString() : null,
      items: merged.map((full) => {
        const { keys, titles: _titles, releaseDate: _date, ...item } = full;
        const works = new Set(keys.flatMap((key) => mine.get(key) ?? []));
        return {
          ...item,
          workId: works.size === 1 && !item.current ? [...works][0]! : null,
          entryIds: [...pairs].flatMap(([entryId, paired]) => (paired === full ? [entryId] : [])),
          added: keys.some((key) => added.has(key)),
        };
      }),
      keys: [...new Set([keyOfTarget(info), ...merged.flatMap((m) => m.keys)])],
      providers: [...new Set(merged.flatMap((m) => m.links.map((l) => l.provider)))],
      problems,
    };
  }

  private async addedTo(workId: string): Promise<AddedTarget[]> {
    const rows = await this.db.query('SELECT provider, external_kind, external_id FROM media_series_added WHERE work_id = $1 ORDER BY added_at', [workId]);
    return rows.map((r) => ({ provider: String(r['provider']) as AddedTarget['provider'], kind: String(r['external_kind']) as InfoKind, externalId: String(r['external_id']) }));
  }

  /** 같은 번호에 연결한 내 (다른) 작품: 번호(keyOfTarget) → 작품들 */
  async ownWorks(userId: string, except: string | null = null): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (const row of await this.db.query<InfoRow>('SELECT work_id, provider, external_kind, external_id FROM media_work_info WHERE user_id = $1', [userId])) {
      const [key, workId] = [keyOfTarget(row), String(row['work_id'])];
      if (workId !== except) out.set(key, [...(out.get(key) ?? []), workId]);
    }
    return out;
  }

  /** 켜진 공급자 모두에서 새로 받는다 */
  fetch(userId: string, workId: string): Promise<WorkSeries | null> {
    const running = this.busy.get(workId);
    if (running) return running;
    const task = this.fetchAll(userId, workId).finally(() => this.busy.delete(workId));
    this.busy.set(workId, task);
    return task;
  }

  private async fetchAll(userId: string, workId: string): Promise<WorkSeries | null> {
    const info = await infoRow(this.db, userId, workId);
    if (!info) return null;
    const states = await this.deps.states();
    const problems: InfoProblem[] = [];
    const attempt = async (id: InfoProviderId, fn: () => Promise<void>): Promise<void> => {
      if (states[id] !== 'ready') return;
      try {
        await fn();
      } catch (err) {
        if (!this.deps.isExpected(err)) throw err;
        problems.push({ provider: id, code: (err as MediaError).code, error: (err as Error).message });
      }
    };
    const provider = String(info['provider']) as InfoProviderId;
    const externalId = String(info['external_id']);
    const kind = info['external_kind'] === 'movie' ? 'movie' : 'tv';
    const lang = String(info['lang']) as InfoLang;

    // 다른 공급자의 번호와 극장판은 Wikidata 가 이어 준다 (없으면 연결한 공급자만)
    let found: { items: Json[]; related: Related } | null = null;
    await attempt('wikidata', async () => {
      found = await this.deps.call('wikidata', async () => {
        const items = await itemsOf(provider, kind, externalId);
        return { items, related: await relatedItems(items) };
      });
    });
    const main: TmdbRoot | null = provider === 'tmdb' ? { kind, id: externalId } : null;
    if (found === null) {
      // 이번에 번호를 알아내지 못한 공급자는 앞서 받은 것을 그대로 두고, 연결한 공급자는 앞서 알아낸 번호로 다시 받는다
      const known = (await this.db.query<{ root: string | null }>('SELECT root FROM media_series WHERE work_id = $1 AND provider = $2', [workId, provider]))[0]?.root ?? null;
      const self = main ? rootText([main]) : externalId;
      const root = known?.split(',')[0] === self ? known : self;
      if (provider === 'tmdb' || provider === 'mal') await attempt(provider, () => this.receive(info, provider, root, lang));
    } else {
      const { items, related } = found as { items: Json[]; related: Related };
      const malRoots = provider === 'mal' ? [externalId] : malRootsOf(items, related);
      await attempt('mal', () => this.receive(info, 'mal', malRoots.join(',') || null, lang));
      let all = related.all;
      const known = await this.db.query<{ external_id: string }>("SELECT external_id FROM media_series_items WHERE work_id = $1 AND provider = 'mal'", [workId]);
      await attempt('wikidata', async () => {
        all = await this.deps.call('wikidata', () => withMalIds(related.all, known.map((r) => String(r.external_id))));
        await this.save(info, 'wikidata', items.map((e) => String(e['id'])).join(',') || null, wikidataSeries(items, all, lang));
      });
      const first = main ?? idsOf(items).tmdb;
      const show = idsOf(related.shows).tmdb;
      const roots = [...(first ? [first] : []), ...(show?.kind === 'tv' ? [show] : []), ...tmdbMoviesOf(all).map((id): TmdbRoot => ({ kind: 'movie', id }))];
      await attempt('tmdb', () => this.receive(info, 'tmdb', rootText(roots) || null, lang));
    }
    return this.read(info, problems, true);
  }

  /** 공급자 하나를 root 에서 다시 받는다 — 사용자가 더한 작품도 함께 */
  private async receive(info: InfoRow, id: 'tmdb' | 'mal', root: string | null, lang: InfoLang): Promise<void> {
    const call = <T>(fn: (key: string) => Promise<T>): Promise<T> => this.deps.call(id, fn);
    let list: FoundItem[] = [];
    if (root && id === 'mal') list = await malSeries(call, root.split(','));
    else if (root) list = await tmdbSeries(call, rootsOf(root), lang);
    const added: FoundItem[] = [];
    for (const a of (await this.addedTo(String(info['work_id']))).filter((x) => x.provider === id)) {
      if (list.some((x) => x.externalId === itemIdOf(a))) continue;
      try {
        added.push(await this.oneItem(a, lang));
      } catch (err) {
        if (!(err instanceof MediaError && err.code === 'INFO_NOT_FOUND')) throw err; // 그 사이트에서 없어진 작품은 빼고
      }
    }
    // 수를 넘으면 저절로 찾은 것부터 줄인다
    await this.save(info, id, root, [...added, ...list]);
  }

  private oneItem(a: AddedTarget, lang: InfoLang): Promise<FoundItem> {
    return this.deps.call(a.provider, (key) => (a.provider === 'mal' ? malItem(key, a.externalId) : tmdbItem(key, a.kind, a.externalId, lang)));
  }

  // ── 직접 더하기 · 짝 ────────────────────────────────────────────────────

  /** 저절로 찾지 못한 작품 하나를 더한다. 연결이 없으면 null */
  async add(userId: string, workId: string, target: AddedTarget): Promise<WorkSeries | null> {
    const info = await infoRow(this.db, userId, workId);
    if (!info) return null;
    const externalId = itemIdOf(target);
    const key = seriesKeyOf(target);
    const items = await readItems(this.db, info);
    if (key === keyOfTarget(info) || items.some((i) => i.keys.includes(key))) throw new MediaError(409, 'SERIES_EXISTS', '이미 시리즈 구성에 있는 작품입니다.');
    if ((await this.addedTo(workId)).length >= MAX_ADDED) throw new MediaError(409, 'SERIES_FULL', `직접 더할 수 있는 작품은 ${MAX_ADDED}개까지입니다.`);
    const item = await this.oneItem(target, String(info['lang']) as InfoLang);
    const refs = await this.posters(target.provider, [item], new Map());
    let saved = false;
    try {
      saved = await this.db.transaction(async (tx) => {
        const now = await infoRow(tx, userId, workId);
        if (!now || keyOfTarget(now) !== keyOfTarget(info)) return false;
        const at = this.deps.now().toISOString();
        await tx.query(
          'INSERT INTO media_series_added (work_id, user_id, provider, external_kind, external_id, added_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (work_id, provider, external_kind, external_id) DO NOTHING',
          [workId, userId, target.provider, target.kind, target.externalId, at],
        );
        await tx.query('DELETE FROM media_series_items WHERE work_id = $1 AND provider = $2 AND external_id = $3', [workId, target.provider, externalId]);
        await this.insertItem(tx, info, target.provider, item, refs.get(externalId) ?? null);
        // 이 공급자에서 처음 받은 것이면 보관 기한을 지킬 줄도 만든다
        await tx.query('INSERT INTO media_series (work_id, user_id, provider, root, fetched_at) VALUES ($1, $2, $3, NULL, $4) ON CONFLICT (work_id, provider) DO NOTHING', [workId, userId, target.provider, at]);
        return true;
      });
    } finally {
      if (!saved) await this.removeFiles([...refs.values()]);
    }
    return this.get(userId, workId);
  }

  /** 카드 하나와 그것을 가진 시리즈 구성. 없으면 null */
  private async find(userId: string, workId: string, itemId: string): Promise<{ info: InfoRow; item: MergedItem } | null> {
    const info = await infoRow(this.db, userId, workId);
    const item = info ? (await readItems(this.db, info)).find((i) => i.id === itemId) : undefined;
    return info && item ? { info, item } : null;
  }

  /** 더한 작품을 뺀다 (그 카드의 짝도 풀림, 시청 기록은 그대로) */
  async removeAdded(userId: string, workId: string, itemId: string): Promise<WorkSeries | null> {
    const found = await this.find(userId, workId, itemId);
    const mine = found ? (await this.addedTo(workId)).filter((a) => found.item.keys.includes(`${a.provider}:${itemIdOf(a)}`)) : [];
    if (mine.length === 0) return null;
    const refs = await this.db.transaction(async (tx) => {
      const gone: string[] = [];
      for (const a of mine) {
        await tx.query('DELETE FROM media_series_added WHERE work_id = $1 AND provider = $2 AND external_kind = $3 AND external_id = $4', [workId, a.provider, a.kind, a.externalId]);
        const at = [workId, a.provider, itemIdOf(a)];
        gone.push(...(await tx.query<{ poster_ref: string | null }>('SELECT poster_ref FROM media_series_items WHERE work_id = $1 AND provider = $2 AND external_id = $3', at)).flatMap((r) => r.poster_ref ?? []));
        await tx.query('DELETE FROM media_series_items WHERE work_id = $1 AND provider = $2 AND external_id = $3', at);
      }
      await dropPairsOf(tx, found!.info, mine.map((a) => `${a.provider}:${itemIdOf(a)}`));
      return gone;
    });
    await this.removeFiles(refs);
    return this.get(userId, workId);
  }

  /** 카드의 번호들 (기록을 만들며 이을 때). 없으면 null */
  async keysOf(userId: string, workId: string, itemId: string): Promise<string[] | null> {
    return (await this.find(userId, workId, itemId))?.item.keys ?? null;
  }

  /** "이 기록과 연결" — itemId 가 null 이면 짝을 푼다. 카드나 항목이 없으면 null */
  async pair(userId: string, workId: string, entryId: string, itemId: string | null): Promise<WorkSeries | null> {
    const keys = itemId === null ? [] : await this.keysOf(userId, workId, itemId);
    const entry = await this.db.query('SELECT id FROM media_entries WHERE id = $1 AND work_id = $2 AND user_id = $3', [entryId, workId, userId]);
    if (!keys || entry.length === 0) return null;
    await this.db.transaction((tx) => setPair(tx, userId, workId, entryId, keys));
    return this.get(userId, workId);
  }

  /** 받은 것으로 그 공급자의 줄을 바꾼다. 받는 사이에 연결이 바뀌었으면 버린다 */
  private async save(info: InfoRow, id: InfoProviderId, root: string | null, found: FoundItem[]): Promise<void> {
    const list = found.slice(0, MAX_ITEMS);
    const workId = String(info['work_id']);
    const old = await this.db.query<{ external_id: string; poster: string | null; poster_ref: string | null }>(
      'SELECT external_id, poster, poster_ref FROM media_series_items WHERE work_id = $1 AND provider = $2',
      [workId, id],
    );
    // 보관 기한이 없는 공급자의 바뀌지 않은 그림은 다시 받지 않는다
    const kept = new Map(PROVIDERS[id].keepDays === null ? old.flatMap((o) => (o.poster && o.poster_ref ? [[o.poster, o.poster_ref] as const] : [])) : []);
    const refs = await this.posters(id, list, kept);
    const fresh = [...refs.values()].filter((ref) => ![...kept.values()].includes(ref));
    let saved = false;
    try {
      saved = await this.db.transaction(async (tx) => {
        const now = await infoRow(tx, String(info['user_id']), workId);
        if (!now || keyOfTarget(now) !== keyOfTarget(info) || now['title'] == null) return false;
        await tx.query('DELETE FROM media_series_items WHERE work_id = $1 AND provider = $2', [workId, id]);
        for (const x of list) await this.insertItem(tx, info, id, x, refs.get(x.externalId) ?? null);
        await tx.query('DELETE FROM media_series WHERE work_id = $1 AND provider = $2', [workId, id]);
        await tx.query('INSERT INTO media_series (work_id, user_id, provider, root, fetched_at) VALUES ($1, $2, $3, $4, $5)', [workId, String(info['user_id']), id, root, this.deps.now().toISOString()]);
        await syncPairs(tx, String(info['user_id']), workId, false);
        return true;
      });
    } finally {
      if (!saved) await this.removeFiles(fresh);
    }
    if (saved) await this.removeFiles(old.flatMap((o) => (o.poster_ref && ![...refs.values()].includes(o.poster_ref) ? [o.poster_ref] : [])));
  }

  private async insertItem(db: DbProvider, info: InfoRow, id: InfoProviderId, x: FoundItem, posterRef: string | null): Promise<void> {
    await db.query(
      `INSERT INTO media_series_items (id, work_id, user_id, provider, external_id, item_type, relation, title, title_local, original_title, release_date, episodes, poster, poster_ref, same_as)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        randomUUID(), String(info['work_id']), String(info['user_id']), id, x.externalId, x.type, x.relation, x.title, x.titleLocal, x.originalTitle,
        x.releaseDate, x.episodes, x.poster, posterRef, JSON.stringify(x.sameAs),
      ],
    );
  }

  /** 포스터를 받아 저장소에 넣는다 (못 받은 것은 빼고). externalId → ref */
  private async posters(id: InfoProviderId, list: FoundItem[], kept: Map<string, string>): Promise<Map<string, string>> {
    const refs = new Map<string, string>();
    const files = this.files;
    if (!files) return refs;
    const provider = PROVIDERS[id];
    const todo = list.filter((x) => x.poster !== null);
    for (let i = 0; i < todo.length; i += POSTERS_AT_ONCE) {
      await Promise.all(
        todo.slice(i, i + POSTERS_AT_ONCE).map(async (x) => {
          const have = kept.get(x.poster!);
          if (have) return void refs.set(x.externalId, have);
          try {
            const data = await this.deps.call(id, () => download(provider.name, provider.posterUrl(x.poster!, 'large')));
            const type = detectImageType(data);
            if (!type) return;
            const name = `${id}-${x.externalId.replace(/:/g, '-')}.${type.ext}`;
            refs.set(x.externalId, (await files.put('media', 'poster', { data, originalName: name, contentType: type.mime })).ref);
          } catch (err) {
            // 그림은 없어도 된다 — 저장소가 잠깐 끊긴 것도 넘어간다
            if (!this.deps.isExpected(err) && !(err instanceof Error && err.name === 'StorageUnavailableError')) throw err;
          }
        }),
      );
    }
    return refs;
  }

  async removeFiles(refs: string[]): Promise<void> {
    for (const ref of refs) if (this.files?.isManagedRef(ref)) await this.files.remove(ref).catch(() => undefined);
  }

  async poster(userId: string, workId: string, itemId: string): Promise<{ data: Buffer; mime: string }> {
    const rows = await this.db.query<{ poster_ref: string | null }>('SELECT poster_ref FROM media_series_items WHERE id = $1 AND work_id = $2 AND user_id = $3', [itemId, workId, userId]);
    const ref = rows[0]?.poster_ref;
    if (!ref || !this.files) throw new MediaError(404, 'INFO_NOT_FOUND', '포스터가 없습니다.');
    const { data } = await this.files.read(ref);
    return { data, mime: detectImageType(data)?.mime ?? 'application/octet-stream' };
  }

  // ── 보관 기간 (하루 한 번) ──────────────────────────────────────────────

  /** 한 번 받은 시리즈 구성만 — 오래된 공급자를 다시 받고, 기한이 지났거나 없어진 것은 지운다 */
  async maintain(): Promise<void> {
    const before = (days: number) => new Date(this.deps.now().getTime() - days * DAY).toISOString();
    for (const id of ['tmdb', 'mal'] as const) {
      const { refreshDays, keepDays, dropWhenGone } = PROVIDERS[id];
      const due = await this.db.query<Record<string, unknown>>(
        `SELECT s.root, i.* FROM media_series s JOIN media_work_info i ON i.work_id = s.work_id
          WHERE s.provider = $1 AND (s.root IS NOT NULL OR EXISTS (SELECT 1 FROM media_series_added a WHERE a.work_id = s.work_id AND a.provider = s.provider))
            AND s.fetched_at < $2 AND i.title IS NOT NULL ORDER BY s.fetched_at LIMIT ${REFRESH_BATCH}`,
        [id, before(refreshDays ?? 0)],
      );
      for (const row of due) {
        try {
          await this.receive(row, id, row['root'] == null ? null : String(row['root']), String(row['lang']) as InfoLang);
        } catch (err) {
          if (!this.deps.isExpected(err)) throw err;
          if (!(err instanceof MediaError && err.code === 'INFO_NOT_FOUND')) break; // 멈춤·키·연결 문제면 내일 다시
          if (dropWhenGone) await this.save(row, id, row['root'] == null ? null : String(row['root']), []);
        }
      }
      if (keepDays !== null) {
        const old = await this.db.query<{ work_id: string; user_id: string }>('SELECT work_id, user_id FROM media_series WHERE provider = $1 AND fetched_at < $2', [id, before(keepDays)]);
        for (const { work_id, user_id } of old) {
          const refs = await this.db.transaction(async (tx) => {
            const rows = await tx.query<{ poster_ref: string | null }>('SELECT poster_ref FROM media_series_items WHERE work_id = $1 AND provider = $2', [work_id, id]);
            await tx.query('DELETE FROM media_series_items WHERE work_id = $1 AND provider = $2', [work_id, id]);
            await tx.query('DELETE FROM media_series WHERE work_id = $1 AND provider = $2', [work_id, id]);
            await syncPairs(tx, user_id, work_id, false);
            return rows.flatMap((r) => r.poster_ref ?? []);
          });
          await this.removeFiles(refs);
        }
      }
    }
  }

  async listPosterRefs(): Promise<string[]> {
    const rows = await this.db.query<{ poster_ref: string }>('SELECT poster_ref FROM media_series_items WHERE poster_ref IS NOT NULL');
    return rows.map((r) => String(r.poster_ref));
  }
}

/** media_series.root 에 적는 모양: 'tv:1001,movie:2001' */
const rootText = (roots: TmdbRoot[]): string => [...new Set(roots.map((r) => `${r.kind}:${r.id}`))].join(',');
const rootsOf = (root: string): TmdbRoot[] =>
  root.split(',').map((x) => {
    const [kind, id] = x.split(':');
    return { kind: kind === 'movie' ? 'movie' : 'tv', id: String(id) };
  });
