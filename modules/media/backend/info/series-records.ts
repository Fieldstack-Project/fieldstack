import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { EntryType, WorkKind } from '../../types/index.js';
import type { InfoProviderId } from '../../types/info.js';
import { seriesKeyOf, type SeriesRelation, type SeriesType } from '../../types/series.js';
import { normalizeSearch } from '../search.js';
import { infoRow, type InfoRow } from './rows.js';
import { daysApart, mergeSeries, type MergedItem, type SeriesRow } from './series-merge.js';

// ── 시리즈 구성과 시청 기록의 짝 ────────────────────────────────────────────
//
// 받은 카드는 다시 받을 때마다 새로 만들어지므로 짝은 공급자의 번호로 적어 둔다(media_series_pairs).
// 저절로 잇는 것은 확실할 때만(autoPairs), 나머지는 사용자가 고른다. 항목에 적힌 값은 여기서 절대 바꾸지 않는다.
// 전체 회차(episodes)는 받은 값이라, 시리즈 구성이 바뀌는 곳마다 syncPairs 를 불러 함께 맞춘다.

const text = (v: unknown): string | null => (v == null ? null : String(v));
const int = (v: unknown): number | null => (v == null ? null : Number(v));
const bool = (v: unknown): boolean => v === true || v === 1;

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
    episodes: int(r['episodes']),
    posterRef: text(r['poster_ref']),
    sameAs: JSON.parse(String(r['same_as'] ?? '[]')) as string[],
  };
}

/** media_series_items 에서 쓰는 번호 (TMDB 시리즈 자신은 시즌으로만 나오므로 항목이 아님) */
export const keyOfTarget = (row: InfoRow): string =>
  seriesKeyOf({ provider: String(row['provider']) as InfoProviderId, kind: row['external_kind'] === 'movie' ? 'movie' : 'tv', externalId: String(row['external_id']) });

/** 받아 둔 시리즈 구성을 하나로 묶어 읽는다 */
export async function readItems(db: DbProvider, info: InfoRow): Promise<MergedItem[]> {
  const rows = await db.query('SELECT * FROM media_series_items WHERE work_id = $1 ORDER BY release_date, external_id', [String(info['work_id'])]);
  return mergeSeries(rows.map(toRow), keyOfTarget(info), String(info['lang']));
}

// ── 확실한 짝 찾기 (순수 함수) ────────────────────────────────────────────

export interface PairEntry {
  id: string;
  entryType: EntryType;
  seqNumber: number | null;
  label: string | null;
  title: string | null;
  totalEpisodes: number | null;
}

/** 이름이 아니라 종류를 적은 말 */
const GENERIC = /^(극장판|영화|번외|외전|스페셜|특별편|총집편|movie|themovie|film|ova|oad|special|specials)?\d*(기|화|편)?$/;
/** 제목 일부만 같아도 되는 길이 — 짧은 말은 우연히 들어 있을 수 있음 */
const MIN_PART = 4;
const SAME_TYPE: Partial<Record<EntryType, SeriesType[]>> = { movie: ['movie'], ova: ['ova', 'special'], oad: ['ova', 'special'], special: ['special', 'ova', 'ona'], other: ['ona', 'ova', 'special'] };
const SHOWS: SeriesType[] = ['season', 'tv', 'ona', 'other'];

/**
 * 항목 → 작품. 어느 쪽에서 봐도 하나뿐일 때만:
 *   시즌: 번호가 같고, 적어 둔 화수와 어긋나지 않고, 같은 날 시작한 다른 작품이 없음(분할 방영)
 *         — 항목의 번호가 공급자의 시즌 수보다 크면 시즌을 나누는 법이 다른 것이라 잇지 않는다
 *   극장판·OVA·스페셜: 종류가 맞고 제목이 같거나 항목 제목이 그 작품 제목에만 들어 있음
 *   영화 작품: 항목이 하나면 연결한 영화 자신
 */
export function autoPairs(items: MergedItem[], entries: PairEntry[], work: { kind: WorkKind; titles: (string | null)[] }): Map<string, MergedItem> {
  const candidates = new Map<string, MergedItem[]>();
  const seasons = entries.filter((e) => e.entryType === 'season' && e.seqNumber !== null);
  const known = Math.max(0, ...items.map((i) => i.seasonNumber ?? 0));
  if (Math.max(0, ...seasons.map((e) => e.seqNumber!)) <= known) {
    for (const e of seasons) {
      const same = items.filter((i) => i.seasonNumber === e.seqNumber);
      const [item] = same;
      const split = item && items.some((o) => o !== item && SHOWS.includes(o.type) && (daysApart(o.releaseDate, item.releaseDate) ?? 99) <= 1);
      const differs = e.totalEpisodes !== null && item?.episodes != null && e.totalEpisodes !== item.episodes;
      if (same.length === 1 && !split && !differs) candidates.set(e.id, same);
    }
  }
  const own = work.titles.map(normalizeSearch).filter((x) => x !== '');
  const films = entries.filter((e) => e.entryType === 'movie');
  for (const e of entries) {
    const types = SAME_TYPE[e.entryType];
    if (!types) continue;
    const current = work.kind === 'movie' && e.entryType === 'movie' && films.length === 1 ? items.filter((i) => i.current && i.type === 'movie') : [];
    const names = [e.title, e.label].map(normalizeSearch).filter((n) => !GENERIC.test(n) && !own.some((x) => x.includes(n)));
    const named = items.filter(
      (i) =>
        types.includes(i.type) &&
        // TMDB 의 "스페셜"은 여러 편을 모아 둔 것
        !i.keys.some((k) => /^tmdb:season:\d+:0$/.test(k)) &&
        i.titles.map(normalizeSearch).some((t) => names.some((n) => t === n || (n.length >= MIN_PART && t.includes(n)))),
    );
    candidates.set(e.id, current.length > 0 ? current : named);
  }
  const out = new Map<string, MergedItem>();
  for (const [entryId, found] of candidates) {
    const [item] = found;
    if (found.length === 1 && [...candidates.values()].filter((list) => list.includes(item!)).length === 1) out.set(entryId, item!);
  }
  return out;
}

// ── 적어 두기 ─────────────────────────────────────────────────────────

interface Pair {
  entryId: string;
  keys: string[];
  byUser: boolean;
  episodes: number | null;
}

async function readPairs(db: DbProvider, workId: string): Promise<Pair[]> {
  const rows = await db.query('SELECT entry_id, item_keys, by_user, episodes FROM media_series_pairs WHERE work_id = $1', [workId]);
  return rows.map((r) => ({ entryId: String(r['entry_id']), keys: JSON.parse(String(r['item_keys'])) as string[], byUser: bool(r['by_user']), episodes: int(r['episodes']) }));
}

const itemOf = (items: MergedItem[], keys: string[]): MergedItem | undefined => {
  for (const key of keys) {
    const item = items.find((i) => i.keys.includes(key));
    if (item) return item;
  }
  return undefined;
};

/** 짝을 지금 시리즈 구성에 맞춘다. auto: 아직 짝이 없는 항목을 확실하면 잇는다. 항목 → 카드를 돌려준다 */
export async function syncPairs(db: DbProvider, userId: string, workId: string, auto = true): Promise<Map<string, MergedItem>> {
  const info = await infoRow(db, userId, workId);
  if (!info) return new Map();
  return sync(db, info, await readItems(db, info), auto);
}

/** syncPairs 와 같지만 이미 읽은 카드(items)로 */
export async function sync(db: DbProvider, info: InfoRow, items: MergedItem[], auto: boolean): Promise<Map<string, MergedItem>> {
  const [userId, workId] = [String(info['user_id']), String(info['work_id'])];
  const pairs = await readPairs(db, workId);
  if (auto && items.length > 0) {
    const entries = (await db.query('SELECT id, entry_type, seq_number, label, title, total_episodes FROM media_entries WHERE work_id = $1', [workId])).map(
      (r): PairEntry => ({
        id: String(r['id']),
        entryType: String(r['entry_type']) as EntryType,
        seqNumber: int(r['seq_number']),
        label: text(r['label']),
        title: text(r['title']),
        totalEpisodes: int(r['total_episodes']),
      }),
    );
    if (entries.some((e) => !pairs.some((p) => p.entryId === e.id))) {
      const [work] = await db.query('SELECT kind, title_ko, title_ja, title_en FROM media_works WHERE id = $1', [workId]);
      const taken = new Set(pairs.map((p) => itemOf(items, p.keys)));
      const found = autoPairs(items, entries, { kind: String(work?.['kind']) as WorkKind, titles: [text(work?.['title_ko']), text(work?.['title_ja']), text(work?.['title_en'])] });
      for (const [entryId, item] of found) {
        if (taken.has(item) || pairs.some((p) => p.entryId === entryId)) continue;
        // 두 화면이 한꺼번에 읽어도 한 줄만
        await db.query(
          'INSERT INTO media_series_pairs (entry_id, work_id, user_id, item_keys, by_user, episodes) VALUES ($1, $2, $3, $4, $5, NULL) ON CONFLICT (entry_id) DO NOTHING',
          [entryId, workId, userId, JSON.stringify(item.keys), false],
        );
        pairs.push({ entryId, keys: item.keys, byUser: false, episodes: null });
      }
    }
  }
  const out = new Map<string, MergedItem>();
  for (const p of pairs) {
    const item = itemOf(items, p.keys);
    if (item) out.set(p.entryId, item);
  }
  for (const p of pairs) {
    const item = out.get(p.entryId);
    // 지금 보이지 않는 번호도 남겨 둔다 — 공급자 하나가 잠깐 빠져도 짝이 풀리지 않게
    const keys = item ? [...item.keys, ...p.keys.filter((k) => !items.some((i) => i.keys.includes(k)))] : p.keys;
    const shared = [...out.values()].filter((x) => x === item).length > 1;
    const episodes = !item || item.type === 'movie' || shared ? null : item.episodes;
    if (episodes === p.episodes && keys.join() === p.keys.join()) continue;
    await db.query('UPDATE media_series_pairs SET item_keys = $1, episodes = $2 WHERE entry_id = $3', [JSON.stringify(keys), episodes, p.entryId]);
  }
  return out;
}

/** 사용자가 고른 짝. keys 가 비면 "짝 없음"으로 적어 저절로 다시 잇지 않게 한다 */
export async function setPair(db: DbProvider, userId: string, workId: string, entryId: string, keys: string[]): Promise<void> {
  await db.query('DELETE FROM media_series_pairs WHERE entry_id = $1', [entryId]);
  await db.query('INSERT INTO media_series_pairs (entry_id, work_id, user_id, item_keys, by_user, episodes) VALUES ($1, $2, $3, $4, $5, NULL)', [entryId, workId, userId, JSON.stringify(keys), true]);
}

/** 뺀 작품과 짝이던 것을 푼다 (그 카드가 다른 번호로 아직 있으면 그대로) */
export async function dropPairsOf(db: DbProvider, info: InfoRow, gone: string[]): Promise<void> {
  const workId = String(info['work_id']);
  const items = await readItems(db, info);
  for (const p of await readPairs(db, workId)) {
    if (p.keys.some((k) => gone.includes(k)) && !itemOf(items, p.keys)) await db.query('DELETE FROM media_series_pairs WHERE entry_id = $1', [p.entryId]);
  }
}

/** 항목을 고쳤으면 저절로 이은 짝은 다시 본다 (사용자가 고른 짝은 그대로) */
export async function forgetAutoPair(db: DbProvider, entryId: string): Promise<void> {
  await db.query('DELETE FROM media_series_pairs WHERE entry_id = $1 AND by_user = $2', [entryId, false]);
}

/** 항목마다 짝인 작품의 전체 회차 (작품 목록·상세에 함께 보냄) */
export async function pairsByEntry(db: DbProvider, userId: string, workId: string | null): Promise<Map<string, { episodes: number | null; byUser: boolean }>> {
  const rows = await db.query(
    `SELECT entry_id, by_user, episodes FROM media_series_pairs WHERE user_id = $1 AND item_keys <> '[]'${workId ? ' AND work_id = $2' : ''}`,
    workId ? [userId, workId] : [userId],
  );
  return new Map(rows.map((r) => [String(r['entry_id']), { episodes: int(r['episodes']), byUser: bool(r['by_user']) }]));
}
