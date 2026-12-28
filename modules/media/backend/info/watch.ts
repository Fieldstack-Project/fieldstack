import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { DEFAULT_WATCH_REGIONS, type RegionWatch, type WatchService } from '../../types/info.js';
import { MediaError } from '../errors.js';
import { detectImageType, type FileStore } from '../file-store.js';
import { count, record, records, text, type Json } from './provider.js';

// ── 볼 수 있는 곳 (TMDB watch providers, 자료 제공 JustWatch) ─────────────────────────
//
// 문서: https://developer.themoviedb.org/reference/tv-series-watch-providers — 출처를 JustWatch 로 꼭 밝혀야 한다(화면).
// 바로 가기 주소는 주지 않는다. 광고·무료(ads·free) 구분은 쓰지 않는다 — 구독·대여·구매만.
// 답 하나에 모든 나라가 함께 오므로 나라를 더 골라도 요청 수는 같다.
// 서비스는 자주 들어오고 빠지므로 작품 정보와 따로 한 달마다 새로 받는다.
// 로고도 TMDB 에서 받은 것이라 같은 보관 기한을 지킨다.

const WATCH_TYPES = ['flatrate', 'rent', 'buy'] as const;
type WatchType = (typeof WATCH_TYPES)[number];
/** 볼 수 있는 곳을 새로 받는 때 (일) */
export const WATCH_REFRESH_DAYS = 30;
const MAX_SERVICES = 20;
const DAY = 86_400_000;

/** 받은 서비스 하나 — logoPath 는 로고를 받을 때만 쓴다 */
export interface FoundService {
  id: number;
  name: string;
  logoPath: string | null;
}
export type FoundRegion = Record<WatchType, FoundService[]> & { link: string | null };
/** 나라 코드 → 그 나라에서 볼 수 있는 곳 */
export type FoundWatch = Record<string, FoundRegion>;

/** 답에는 모든 나라가 함께 온다 — 고른 나라만 남긴다 (볼 곳이 없는 나라는 빈 목록) */
export function parseWatch(body: Json, regions: string[], logoOf: (v: unknown) => string | null): FoundWatch {
  const results = record(body['results']);
  return Object.fromEntries(regions.map((region) => [region, parseRegion(record(results[region]), logoOf)]));
}

function parseRegion(found: Json, logoOf: (v: unknown) => string | null): FoundRegion {
  const list = (type: WatchType): FoundService[] => {
    const order = (r: Json) => (typeof r['display_priority'] === 'number' ? r['display_priority'] : Number.MAX_SAFE_INTEGER);
    const seen = new Set<number>();
    return records(found[type])
      .sort((a, b) => order(a) - order(b))
      .flatMap((r) => {
        const id = count(r['provider_id']);
        const name = text(r['provider_name'], 100);
        if (id === null || !name || seen.has(id)) return [];
        seen.add(id);
        return { id, name, logoPath: logoOf(r['logo_path']) };
      })
      .slice(0, MAX_SERVICES);
  };
  const link = text(found['link'], 500);
  return { link: link?.startsWith('https://www.themoviedb.org/') ? link : null, flatrate: list('flatrate'), rent: list('rent'), buy: list('buy') };
}

export const servicesOf = (watch: FoundWatch): FoundService[] => Object.values(watch).flatMap((w) => WATCH_TYPES.flatMap((type) => w[type]));

/** 표에 넣는 글 (로고는 media_watch_logos 에 따로) */
export function packWatch(watch: FoundWatch): string {
  const list = (services: FoundService[]) => services.map(({ id, name }) => ({ id, name }));
  return JSON.stringify(
    Object.fromEntries(Object.entries(watch).map(([region, w]) => [region, { link: w.link, flatrate: list(w.flatrate), rent: list(w.rent), buy: list(w.buy) }])),
  );
}

const parsed = (packed: unknown): Json => (packed == null ? {} : record(JSON.parse(String(packed))));

/** 고른 나라 중 아직 받지 않은 것이 있는지 */
export const missesRegion = (packed: unknown, regions: string[]): boolean => {
  const have = parsed(packed);
  return regions.some((region) => have[region] === undefined);
};

/** 서비스 번호 → 로고 버전 (받은 로고가 있는 것만) */
export async function logoVersions(db: DbProvider): Promise<Map<number, string>> {
  const rows = await db.query<{ service_id: unknown; logo_ref: string }>('SELECT service_id, logo_ref FROM media_watch_logos WHERE logo_ref IS NOT NULL');
  return new Map(rows.map((r) => [Number(r.service_id), String(r.logo_ref).slice(-12)]));
}

/** 고른 나라의 차례대로 (받은 것만) */
export function unpackWatch(packed: unknown, regions: string[], logos: Map<number, string>): RegionWatch[] {
  const have = parsed(packed);
  return regions.flatMap((region) => {
    if (have[region] === undefined) return [];
    const w = record(have[region]);
    const list = (type: WatchType): WatchService[] =>
      records(w[type]).map((s) => ({ id: Number(s['id']), name: String(s['name']), logo: logos.get(Number(s['id'])) ?? null }));
    return { region, link: text(w['link'], 500), flatrate: list('flatrate'), rent: list('rent'), buy: list('buy') };
  });
}

// ── 받을 나라 (사용자마다) ───────────────────────────────────────────────

const REGION = /^[A-Z]{2}$/;

export async function watchRegions(db: DbProvider, userId: string): Promise<string[]> {
  const rows = await db.query<{ watch_regions: string }>('SELECT watch_regions FROM media_settings WHERE user_id = $1', [userId]);
  return rows[0] ? rows[0].watch_regions.split(',').filter((r) => REGION.test(r)) : DEFAULT_WATCH_REGIONS;
}

export async function saveWatchRegions(db: DbProvider, userId: string, regions: string[]): Promise<void> {
  await db.query(
    `INSERT INTO media_settings (user_id, watch_regions, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET watch_regions = excluded.watch_regions, updated_at = excluded.updated_at`,
    [userId, regions.join(','), new Date().toISOString()],
  );
}

interface LogoRow extends Record<string, unknown> {
  service_id: unknown;
  logo_path: string;
  logo_ref: string | null;
  fetched_at: unknown;
}

/** 서비스 로고 — 서비스마다 한 번 받아 저장소에 두고 모든 작품이 함께 쓴다 */
export class WatchLogos {
  /** 같은 로고를 동시에 두 번 받지 않게 */
  private readonly busy = new Map<number, Promise<void>>();

  constructor(
    private readonly db: DbProvider,
    private readonly files: FileStore | null,
    /** 로고 그림을 받는다. 못 받으면 MediaError 나 연동 멈춤 오류 */
    private readonly fetchLogo: (logoPath: string) => Promise<Buffer>,
    private readonly isExpected: (err: unknown) => boolean,
    private readonly days: { refresh: number; keep: number },
    private readonly now: () => Date,
  ) {}

  private older(row: LogoRow, days: number): boolean {
    return new Date(row.fetched_at as string | Date).getTime() < this.now().getTime() - days * DAY;
  }

  private async rows(): Promise<LogoRow[]> {
    return this.db.query<LogoRow>('SELECT * FROM media_watch_logos ORDER BY service_id');
  }

  /** 없거나 바뀌었거나 오래된 로고만 받는다. 못 받아도 괜찮다 (화면에는 이름) */
  async ensure(services: FoundService[]): Promise<void> {
    if (!this.files) return;
    const have = new Map((await this.rows()).map((r) => [Number(r.service_id), r]));
    const wanted = new Map(services.flatMap((s) => (s.logoPath ? [[s.id, s.logoPath] as const] : [])));
    await Promise.all(
      [...wanted].map(([id, logoPath]) => {
        const row = have.get(id);
        if (row?.logo_ref && row.logo_path === logoPath && !this.older(row, this.days.refresh)) return undefined;
        return this.receive(id, logoPath, row);
      }),
    );
  }

  private receive(id: number, logoPath: string, row: LogoRow | undefined): Promise<void> {
    const running = this.busy.get(id);
    if (running) return running;
    const task = this.download(id, logoPath, row).finally(() => this.busy.delete(id));
    this.busy.set(id, task);
    return task;
  }

  private async download(id: number, logoPath: string, row: LogoRow | undefined): Promise<void> {
    const files = this.files!;
    let ref: string | null = null;
    try {
      const data = await this.fetchLogo(logoPath);
      const type = detectImageType(data);
      if (type) ref = (await files.put('media', 'service-logo', { data, originalName: `tmdb-service-${id}.${type.ext}`, contentType: type.mime })).ref;
    } catch (err) {
      if (!this.isExpected(err)) throw err;
    }
    if (ref === null && row?.logo_ref) return; // 앞서 받은 것을 기한까지 그대로 쓴다
    try {
      await this.db.query(
        `INSERT INTO media_watch_logos (service_id, logo_path, logo_ref, fetched_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (service_id) DO UPDATE SET logo_path = excluded.logo_path, logo_ref = excluded.logo_ref, fetched_at = excluded.fetched_at`,
        [id, logoPath, ref, this.now().toISOString()],
      );
    } catch (err) {
      await this.removeFile(ref); // 표에 못 적었으면 방금 쓴 파일을 남기지 않음
      throw err;
    }
    await this.removeFile(row?.logo_ref ?? null);
  }

  private async removeFile(ref: string | null): Promise<void> {
    if (ref && this.files?.isManagedRef(ref)) await this.files.remove(ref).catch(() => undefined);
  }

  async read(id: number): Promise<{ data: Buffer; mime: string }> {
    const row = (await this.db.query<LogoRow>('SELECT * FROM media_watch_logos WHERE service_id = $1', [id]))[0];
    if (!row?.logo_ref || !this.files) throw new MediaError(404, 'INFO_NOT_FOUND', '로고가 없습니다.');
    const { data } = await this.files.read(row.logo_ref);
    return { data, mime: detectImageType(data)?.mime ?? 'application/octet-stream' };
  }

  /** 하루 한 번: 쓰는 작품이 없는 로고는 지우고, 오래된 것은 다시 받고, 기한까지 못 받은 것은 그림을 지운다 */
  async maintain(): Promise<void> {
    const used = new Set<number>();
    for (const { watch } of await this.db.query<{ watch: string }>('SELECT watch FROM media_work_info WHERE watch IS NOT NULL')) {
      for (const w of Object.values(parsed(watch)).map(record)) for (const type of WATCH_TYPES) for (const s of records(w[type])) used.add(Number(s['id']));
    }
    for (const row of await this.rows()) {
      const id = Number(row.service_id);
      if (!used.has(id)) {
        await this.db.query('DELETE FROM media_watch_logos WHERE service_id = $1', [id]);
        await this.removeFile(row.logo_ref);
      } else if (!row.logo_ref || this.older(row, this.days.refresh)) {
        await this.receive(id, row.logo_path, row);
        const after = (await this.db.query<LogoRow>('SELECT * FROM media_watch_logos WHERE service_id = $1', [id]))[0];
        if (after?.logo_ref && this.older(after, this.days.keep)) {
          await this.db.query('UPDATE media_watch_logos SET logo_ref = NULL WHERE service_id = $1', [id]);
          await this.removeFile(after.logo_ref);
        }
      }
    }
  }

  /** 저장소 이동·백업이 쓰는 로고 목록 */
  async listRefs(): Promise<string[]> {
    return (await this.rows()).flatMap((r) => r.logo_ref ?? []);
  }
}
