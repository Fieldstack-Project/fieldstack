import { randomUUID } from 'node:crypto';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { InfoLang, InfoProblem, InfoProviderId, InfoStates } from '../../types/info.js';
import type { SeriesRelation, SeriesType, WorkSeries } from '../../types/series.js';
import { MediaError } from '../errors.js';
import { detectImageType, type FileStore } from '../file-store.js';
import { mal, malSeries } from './mal.js';
import { download, type InfoProvider, type Json } from './provider.js';
import { infoRow, type InfoRow } from './rows.js';
import { mergeSeries, type SeriesRow } from './series-merge.js';
import { tmdb, tmdbSeries } from './tmdb.js';
import { idsOf, itemsOf, wikidata, wikidataSeries } from './wikidata.js';

// ── 시리즈 구성 (시즌·속편·전편·극장판·외전) ─────────────────────────────────
//
// 연결한 작품에서 시작해 공급자마다 이어지는 작품을 받아 둔다: TMDB 시즌·컬렉션, MAL related_anime, Wikidata 시리즈·앞뒤 작품.
// 보여 주기만 한다 — 사용자의 기록(항목·화수)은 건드리지 않고, 밖으로는 번호만 보낸다(제목은 보내지 않음).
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

const text = (v: unknown): string | null => (v == null ? null : String(v));

function toRow(r: Record<string, unknown>): SeriesRow {
  return {
    id: String(r['id']),
    provider: String(r['provider']) as InfoProviderId,
    externalId: String(r['external_id']),
    type: String(r['item_type']) as SeriesType,
    relation: text(r['relation']) as SeriesRelation | null,
    title: String(r['title']),
    titleLocal: text(r['title_local']),
    originalTitle: text(r['original_title']),
    releaseDate: text(r['release_date']),
    episodes: r['episodes'] == null ? null : Number(r['episodes']),
    posterRef: text(r['poster_ref']),
    sameAs: JSON.parse(String(r['same_as'] ?? '[]')) as string[],
  };
}

/** media_series_items 에서 쓰는 번호 (TMDB 시리즈 자신은 시즌으로만 나오므로 항목이 아님) */
const keyOfTarget = (row: InfoRow): string =>
  row['provider'] === 'tmdb' ? `tmdb:${String(row['external_kind'])}:${String(row['external_id'])}` : `${String(row['provider'])}:${String(row['external_id'])}`;

/** 작품의 시리즈 구성을 표에서 지우고 포스터 ref 를 준다 (연결을 바꾸거나 끊거나 작품을 지울 때, 트랜잭션 안에서) */
export async function dropSeries(db: DbProvider, workId: string): Promise<string[]> {
  const rows = await db.query<{ poster_ref: string | null }>('SELECT poster_ref FROM media_series_items WHERE work_id = $1', [workId]);
  await db.query('DELETE FROM media_series_items WHERE work_id = $1', [workId]);
  await db.query('DELETE FROM media_series WHERE work_id = $1', [workId]);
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
    if (!info) return null;
    const states = await this.db.query<{ fetched_at: unknown }>('SELECT fetched_at FROM media_series WHERE work_id = $1', [workId]);
    const rows = (await this.db.query('SELECT * FROM media_series_items WHERE work_id = $1 ORDER BY release_date, external_id', [workId])).map(toRow);
    const merged = mergeSeries(rows, keyOfTarget(info), String(info['lang']));
    const mine = await this.ownWorks(userId, workId);
    return {
      fetchedAt: states.length > 0 ? new Date(Math.min(...states.map((s) => new Date(s.fetched_at as string | Date).getTime()))).toISOString() : null,
      items: merged.map(({ keys, ...item }) => {
        const works = new Set(keys.flatMap((key) => mine.get(key) ?? []));
        return { ...item, workId: works.size === 1 && !item.current ? [...works][0]! : null };
      }),
      providers: [...new Set(merged.flatMap((m) => m.links.map((l) => l.provider)))],
      problems,
    };
  }

  /** 같은 번호에 연결한 내 다른 작품: 번호 → 작품들 */
  private async ownWorks(userId: string, except: string): Promise<Map<string, string[]>> {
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

    // 다른 공급자의 번호는 Wikidata 가 이어 준다 (없으면 연결한 공급자만)
    let items: Json[] | null = null;
    await attempt('wikidata', async () => {
      items = await this.deps.call('wikidata', () => itemsOf(provider, kind, externalId));
    });
    const ids = idsOf(items ?? []);
    const malRoots = provider === 'mal' ? [externalId] : ids.mal;
    const tmdbRoot = provider === 'tmdb' ? { kind, id: externalId } : ids.tmdb;
    // 이번에 번호를 알아내지 못한 공급자는 앞서 받은 것을 그대로 둔다
    const knows = (id: InfoProviderId) => provider === id || items !== null;

    if (knows('tmdb')) await attempt('tmdb', () => this.receive(info, 'tmdb', tmdbRoot && `${tmdbRoot.kind}:${tmdbRoot.id}`, lang));
    if (knows('mal')) await attempt('mal', () => this.receive(info, 'mal', malRoots.length > 0 ? malRoots.join(',') : null, lang));
    if (items !== null) {
      const known = await this.db.query<{ external_id: string }>("SELECT external_id FROM media_series_items WHERE work_id = $1 AND provider = 'mal'", [workId]);
      const found = items as Json[];
      await attempt('wikidata', async () => {
        const list = await this.deps.call('wikidata', () => wikidataSeries(found, known.map((r) => String(r.external_id)), lang));
        await this.save(info, 'wikidata', found.map((e) => String(e['id'])).join(',') || null, list);
      });
    }
    return this.get(userId, workId, problems);
  }

  /** 공급자 하나를 root 에서 다시 받는다 */
  private async receive(info: InfoRow, id: 'tmdb' | 'mal', root: string | null, lang: InfoLang): Promise<void> {
    let list: FoundItem[] = [];
    if (root && id === 'mal') list = await malSeries((fn) => this.deps.call('mal', fn), root.split(','));
    else if (root) {
      const [kind, externalId] = root.split(':') as ['tv' | 'movie', string];
      list = await this.deps.call('tmdb', (key) => tmdbSeries(key, kind, externalId, lang));
    }
    await this.save(info, id, root, list);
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
        for (const x of list) {
          await tx.query(
            `INSERT INTO media_series_items (id, work_id, user_id, provider, external_id, item_type, relation, title, title_local, original_title, release_date, episodes, poster, poster_ref, same_as)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
            [
              randomUUID(), workId, String(info['user_id']), id, x.externalId, x.type, x.relation, x.title, x.titleLocal, x.originalTitle,
              x.releaseDate, x.episodes, x.poster, refs.get(x.externalId) ?? null, JSON.stringify(x.sameAs),
            ],
          );
        }
        await tx.query('DELETE FROM media_series WHERE work_id = $1 AND provider = $2', [workId, id]);
        await tx.query('INSERT INTO media_series (work_id, user_id, provider, root, fetched_at) VALUES ($1, $2, $3, $4, $5)', [workId, String(info['user_id']), id, root, this.deps.now().toISOString()]);
        return true;
      });
    } finally {
      if (!saved) await this.removeFiles(fresh);
    }
    if (saved) await this.removeFiles(old.flatMap((o) => (o.poster_ref && ![...refs.values()].includes(o.poster_ref) ? [o.poster_ref] : [])));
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
          WHERE s.provider = $1 AND s.root IS NOT NULL AND s.fetched_at < $2 AND i.title IS NOT NULL ORDER BY s.fetched_at LIMIT ${REFRESH_BATCH}`,
        [id, before(refreshDays ?? 0)],
      );
      for (const row of due) {
        try {
          await this.receive(row, id, String(row['root']), String(row['lang']) as InfoLang);
        } catch (err) {
          if (!this.deps.isExpected(err)) throw err;
          if (!(err instanceof MediaError && err.code === 'INFO_NOT_FOUND')) break; // 멈춤·키·연결 문제면 내일 다시
          if (dropWhenGone) await this.save(row, id, String(row['root']), []);
        }
      }
      if (keepDays !== null) {
        const old = await this.db.query<{ work_id: string }>('SELECT work_id FROM media_series WHERE provider = $1 AND fetched_at < $2', [id, before(keepDays)]);
        for (const { work_id } of old) {
          const refs = await this.db.transaction(async (tx) => {
            const rows = await tx.query<{ poster_ref: string | null }>('SELECT poster_ref FROM media_series_items WHERE work_id = $1 AND provider = $2', [work_id, id]);
            await tx.query('DELETE FROM media_series_items WHERE work_id = $1 AND provider = $2', [work_id, id]);
            await tx.query('DELETE FROM media_series WHERE work_id = $1 AND provider = $2', [work_id, id]);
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
