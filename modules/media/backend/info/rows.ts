import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { InfoKind, InfoProviderId, WorkInfo, WorkInfoBrief } from '../../types/info.js';
import { normalizeSearch } from '../search.js';
import { logoVersions, unpackWatch, watchRegions } from './watch.js';

// ── 연결한 정보 행 읽기 (작품 목록·상세와 정보 서비스가 함께 씀) ─────────────────

export type InfoRow = Record<string, unknown>;

const text = (v: unknown): string | null => (v == null ? null : String(v));
const int = (v: unknown): number | null => (v == null ? null : Number(v));

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));

const PAGE: Record<InfoProviderId, (kind: InfoKind, id: string) => string> = {
  tmdb: (kind, id) => `https://www.themoviedb.org/${kind}/${id}`,
  mal: (_kind, id) => `https://myanimelist.net/anime/${id}`,
  wikidata: (_kind, id) => `https://www.wikidata.org/wiki/${id}`,
};

export async function toInfo(db: DbProvider, r: InfoRow): Promise<WorkInfo> {
  const provider = String(r['provider']) as InfoProviderId;
  const kind = String(r['external_kind']) as InfoKind;
  const externalId = String(r['external_id']);
  const regions = r['watch'] == null ? [] : await watchRegions(db, String(r['user_id']));
  const watched = regions.length > 0 ? unpackWatch(r['watch'], regions, await logoVersions(db)) : [];
  return {
    provider,
    kind,
    externalId,
    url: PAGE[provider](kind, externalId),
    title: text(r['title']),
    titleLocal: text(r['title_local']),
    titleLocalFrom: text(r['title_local_from']) as InfoProviderId | null,
    originalTitle: text(r['original_title']),
    overview: text(r['overview']),
    releaseDate: text(r['release_date']),
    seasons: int(r['seasons']),
    episodes: int(r['episodes']),
    genres: JSON.parse(String(r['genres'] ?? '[]')) as string[],
    watch:
      r['watch'] != null
        ? { fetchedAt: iso(r['watch_fetched_at'] ?? r['fetched_at']), regions: watched, pending: regions.filter((x) => !watched.some((w) => w.region === x)) }
        : null,
    hasPoster: r['poster_ref'] != null,
    fetchedAt: iso(r['fetched_at']),
    expired: r['title'] == null,
  };
}

export async function infoRow(db: DbProvider, userId: string, workId: string): Promise<InfoRow | null> {
  const rows = await db.query<InfoRow>('SELECT * FROM media_work_info WHERE user_id = $1 AND work_id = $2', [userId, workId]);
  return rows[0] ?? null;
}

/** 작품 ID → 목록에 쓰는 짧은 정보와 받은 포스터 ref */
export async function infoBriefs(db: DbProvider, userId: string): Promise<Map<string, WorkInfoBrief & { posterRef: string | null }>> {
  const rows = await db.query<InfoRow>('SELECT work_id, provider, original_title, release_date, poster_ref, watch FROM media_work_info WHERE user_id = $1', [userId]);
  const watched = rows.some((r) => r['watch'] != null);
  const logos = watched ? await logoVersions(db) : new Map<number, string>();
  const regions = watched ? await watchRegions(db, userId) : [];
  const streaming = (packed: unknown): WorkInfoBrief['streaming'] => {
    const first = unpackWatch(packed, regions, logos).find((w) => w.flatrate.length > 0);
    return first ? { region: first.region, first: first.region === regions[0], services: first.flatrate } : null;
  };
  return new Map(
    rows.map((r) => [
      String(r['work_id']),
      {
        provider: String(r['provider']) as InfoProviderId,
        originalTitle: text(r['original_title']),
        year: r['release_date'] == null ? null : Number(String(r['release_date']).slice(0, 4)),
        streaming: streaming(r['watch']),
        posterRef: text(r['poster_ref']),
      },
    ]),
  );
}

/** 연결해 받은 정보의 제목·원제가 검색어(정규화한 것)를 담은 작품들 — 사용자가 적지 않은 원제로도 내 목록에서 찾게 */
export async function worksByInfoTitle(db: DbProvider, userId: string, q: string): Promise<string[]> {
  const rows = await db.query<InfoRow>('SELECT work_id, title, title_local, original_title FROM media_work_info WHERE user_id = $1', [userId]);
  return rows.filter((r) => [r['title'], r['title_local'], r['original_title']].some((x) => normalizeSearch(text(x)).includes(q))).map((r) => String(r['work_id']));
}
