import { randomUUID } from 'node:crypto';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type {
  EntryType,
  LinkType,
  MediaCategory,
  MediaEntry,
  MediaLink,
  MediaReview,
  MediaWork,
  MediaWorkDetail,
  MediaWorkSummary,
  OwnedItem,
  OwnedType,
  ProgressAction,
  ProgressResult,
  RunStatus,
  WatchRun,
  WatchStatus,
  WorkKind,
  WorkSort,
} from '../types/index.js';
import { isMovieEntry } from '../types/series.js';
import { readBooks } from './book-rows.js';
import { MediaError } from './errors.js';
import { putImage, readImage, removeImage, type FileStore } from './file-store.js';
import { infoBriefs, infoRow, toInfo, worksByInfoTitle } from './info/rows.js';
import { dropSeries } from './info/series.js';
import { forgetAutoPair, pairsByEntry, setPair, syncPairs } from './info/series-records.js';
import { buildSearchKey, normalizeSearch } from './search.js';
import { sortWorks } from './sort.js';

// ── 미디어 기록 서비스 ──────────────────────────────────────────────
//
// 모든 조회·변경은 user_id 로 묶는다 — 다른 사용자의 작품·항목·회차 ID 를 주면 "없음"(404)과 같게 처리.
//
// 시청 상태 흐름 (항목마다):
//   예정 ──(다음 화 / 시청 중)──▶ 시청 중 ──(마지막 화 / 완료)──▶ 완료 ──(다시 보기)──▶ 시청 중(2회차) …
//                                   │  ▲                           │
//                                   ▼  │                           ▼
//                                   보류                       후속작 대기
// 회차(media_watch_runs): 처음 볼 때 1회차, "다시 보기"마다 새 회차. 지난 회차(완료 날짜·화수)는 그대로 남는다.
// 회차를 직접 지워 하나도 안 남으면 어떤 상태였든 "예정"으로 돌아간다 (남아 있으면 상태는 그대로).
// 빠른 기록(다음 화·상태 바꾸기·다시 보기)은 전·후를 media_progress_log 에 남겨 되돌리기를 할 수 있다.
// 되돌리기는 지금 상태가 그 기록 직후와 같을 때만 (그 뒤에 손으로 고쳤으면 409 — 고친 것을 덮어쓰지 않음).

export { MediaError };

/** '…(으)로' 대신 바른 조사 */
const STATUS_TO: Record<WatchStatus, string> = {
  planned: '예정으로',
  watching: '시청 중으로',
  completed: '완료로',
  on_hold: '보류로',
  waiting_sequel: '후속작 대기로',
};

const DEFAULT_CATEGORIES = [
  { name: 'TOP Pick', color: '#f5b301' },
  { name: 'Middle Pick', color: '#4c8bf5' },
  { name: 'HOT', color: '#ef4444' },
];

/** 되돌리기 기록은 항목마다 최근 것만 남긴다 */
const LOG_KEEP = 30;

type Row = Record<string, unknown>;

function iso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return v == null ? '' : String(v);
}
function str(v: unknown): string | null {
  return v == null ? null : String(v);
}
function int(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function bool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 't' || v === 'true';
}
function jsonList(v: unknown): string[] {
  if (typeof v !== 'string' || v === '') return [];
  try {
    const parsed = JSON.parse(v) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
/** 지금 시각 — 같은 밀리초에 여러 줄을 써도 순서가 남게 항상 앞보다 1ms 이상 뒤 (목록 순서가 DB 마다 같게) */
let lastStamp = 0;
export function nowIso(): string {
  const t = Math.max(Date.now(), lastStamp + 1);
  lastStamp = t;
  return new Date(t).toISOString();
}
/** 서버 시간대의 오늘 (사용자 시간대를 모르면) */
function localToday(): string {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// ── 행 → 객체 ─────────────────────────────────────────────────────

function toRun(r: Row): WatchRun {
  return {
    id: String(r['id']),
    entryId: String(r['entry_id']),
    runNumber: Number(r['run_number']),
    status: String(r['status']) as RunStatus,
    startedOn: str(r['started_on']),
    finishedOn: str(r['finished_on']),
    startEpisode: int(r['start_episode']),
    lastEpisode: int(r['last_episode']),
    memo: str(r['memo']),
    createdAt: iso(r['created_at']),
    updatedAt: iso(r['updated_at']),
  };
}

/** infoPoster: 연결한 정보에서 받은 포스터 — 사용자가 올린 것이 있으면 그쪽이 먼저 */
function toWork(r: Row, categoryIds: string[], infoPoster: string | null = null): MediaWork {
  const own = str(r['poster_ref']);
  const poster = own ?? infoPoster;
  return {
    id: String(r['id']),
    kind: String(r['kind']) as WorkKind,
    titleKo: str(r['title_ko']),
    titleJa: str(r['title_ja']),
    titleEn: str(r['title_en']),
    aliases: jsonList(r['aliases']),
    tags: jsonList(r['tags']),
    memo: str(r['memo']),
    hasPoster: poster !== null,
    posterSource: own ? 'own' : infoPoster ? 'info' : null,
    posterVersion: poster ? poster.slice(-12) : null,
    sourceRef: str(r['source_ref']),
    categoryIds,
    createdAt: iso(r['created_at']),
    updatedAt: iso(r['updated_at']),
  };
}

function toReview(r: Row): MediaReview {
  return {
    id: String(r['id']),
    workId: String(r['work_id']),
    entryId: str(r['entry_id']),
    body: str(r['body']),
    memo: str(r['memo']),
    sourceRef: str(r['source_ref']),
    userEditedAt: r['user_edited_at'] == null ? null : iso(r['user_edited_at']),
    createdAt: iso(r['created_at']),
    updatedAt: iso(r['updated_at']),
  };
}

function toOwned(r: Row): OwnedItem {
  return {
    id: String(r['id']),
    workId: String(r['work_id']),
    entryId: str(r['entry_id']),
    itemType: String(r['item_type']) as OwnedType,
    label: str(r['label']),
    quantity: int(r['quantity']),
    owned: bool(r['owned']),
    store: str(r['store']),
    memo: str(r['memo']),
    createdAt: iso(r['created_at']),
    updatedAt: iso(r['updated_at']),
  };
}

function toLink(r: Row): MediaLink {
  return {
    id: String(r['id']),
    workId: String(r['work_id']),
    entryId: str(r['entry_id']),
    linkType: String(r['link_type']) as LinkType,
    label: str(r['label']),
    version: str(r['version']),
    url: String(r['url']),
    sortOrder: Number(r['sort_order'] ?? 0),
  };
}

function toCategory(r: Row): MediaCategory {
  return { id: String(r['id']), name: String(r['name']), color: str(r['color']), sortOrder: Number(r['sort_order'] ?? 0) };
}

// ── 되돌리기용 상태 ───────────────────────────────────────────────

interface RunSnap {
  id: string;
  status: RunStatus;
  lastEpisode: number | null;
  startedOn: string | null;
  finishedOn: string | null;
}
interface ProgressState {
  entryStatus: WatchStatus;
  run: RunSnap | null;
}

function snapOf(run: WatchRun | null): RunSnap | null {
  return run
    ? { id: run.id, status: run.status, lastEpisode: run.lastEpisode, startedOn: run.startedOn, finishedOn: run.finishedOn }
    : null;
}
function sameRun(a: RunSnap | null, b: RunSnap | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.lastEpisode === b.lastEpisode &&
    a.startedOn === b.startedOn &&
    a.finishedOn === b.finishedOn
  );
}
/** 시작 화수가 그 회차의 기록과 맞는지 — 본 기록을 지우지 않게 맞지 않으면 거절한다 */
function checkStart(entry: Row, start: number | null, last: number | null): void {
  if (start === null) return;
  const total = int(entry['total_episodes']);
  if (isMovieEntry({ entryType: String(entry['entry_type']) as EntryType, totalEpisodes: total })) {
    throw new MediaError(400, 'NO_START_EPISODE', '극장판에는 시작 화수가 없습니다.');
  }
  if (last !== null && last > 0 && start > last) {
    throw new MediaError(409, 'START_AFTER_RECORDED', `이미 ${last}화까지 본 기록이 있어 ${start}화부터로 할 수 없습니다. 본 화가 잘못 적혀 있으면 마지막으로 본 화도 함께 고쳐 주세요.`);
  }
  if (total !== null && start > total) {
    throw new MediaError(400, 'START_AFTER_TOTAL', `시작 화수가 전체 화수(${total}화)보다 큽니다.`);
  }
}
/** 끝낸 날이 시작한 날보다 앞인지 ('YYYY-MM-DD' 는 글자 차례가 날짜 차례) */
function checkDates(startedOn: string | null, finishedOn: string | null): void {
  if (startedOn !== null && finishedOn !== null && finishedOn < startedOn) {
    throw new MediaError(400, 'FINISHED_BEFORE_STARTED', `끝낸 날(${finishedOn})이 시작한 날(${startedOn})보다 앞입니다.`);
  }
}
function sameState(a: ProgressState, b: ProgressState): boolean {
  return a.entryStatus === b.entryStatus && sameRun(a.run, b.run);
}

interface LogRow {
  id: string;
  entryId: string;
  seq: number;
  action: ProgressAction['action'];
  before: ProgressState;
  after: ProgressState & { summary?: string };
  createdRunId: string | null;
  createdAt: string;
}

function toLog(r: Row): LogRow {
  return {
    id: String(r['id']),
    entryId: String(r['entry_id']),
    seq: Number(r['seq']),
    action: String(r['action']) as LogRow['action'],
    before: JSON.parse(String(r['before_state'])) as ProgressState,
    after: JSON.parse(String(r['after_state'])) as LogRow['after'],
    createdRunId: str(r['created_run_id']),
    createdAt: iso(r['created_at']),
  };
}

// ── 입력 ─────────────────────────────────────────────────────────

export interface EntryInput {
  entryType: EntryType;
  seqNumber?: number | null;
  label?: string | null;
  title?: string | null;
  totalEpisodes?: number | null;
  status?: WatchStatus;
  sortOrder?: number;
  memo?: string | null;
  /** 가져오기용 출처 (화면에서는 쓰지 않음) */
  sourceRef?: string | null;
  /** 가져오기용: 회차를 그대로 넣는다 (없으면 상태에 맞춰 1회차를 만들고, 빈 배열이면 만들지 않음) */
  runs?: RunInput[];
}

export interface WorkInput {
  kind: WorkKind;
  titleKo?: string | null;
  titleJa?: string | null;
  titleEn?: string | null;
  aliases?: string[];
  tags?: string[];
  memo?: string | null;
  categoryIds?: string[];
  entries?: EntryInput[];
  /** 새 작품과 함께 적은 후기 (작품 전체) */
  review?: string | null;
  sourceRef?: string | null;
}

export interface RunInput {
  status?: RunStatus;
  startedOn?: string | null;
  finishedOn?: string | null;
  /** null·1 이면 1화부터 */
  startEpisode?: number | null;
  lastEpisode?: number | null;
  memo?: string | null;
}

export interface ReviewInput {
  entryId?: string | null;
  body?: string | null;
  memo?: string | null;
}

export interface OwnedInput {
  entryId?: string | null;
  itemType?: OwnedType;
  label?: string | null;
  quantity?: number | null;
  owned?: boolean;
  store?: string | null;
  memo?: string | null;
}

export interface LinkInput {
  entryId?: string | null;
  linkType?: LinkType;
  label?: string | null;
  version?: string | null;
  url?: string;
  sortOrder?: number;
}

export interface ListFilter {
  q?: string;
  /** 연결해 받은 정보의 제목·원제로도 찾는다 (화면의 목록만 — media.library 로는 쓰지 않음) */
  matchInfo?: boolean;
  status?: WatchStatus;
  kind?: WorkKind;
  category?: string;
  tag?: string;
  /** 기본: 최근에 기록하거나 고친 것부터 */
  sort?: WorkSort;
}

export interface MediaServiceOptions {
  /** 사용자 시간대의 오늘 ('YYYY-MM-DD') — 없으면 서버 시간대 */
  todayOf?: (userId: string) => Promise<string>;
}

export class MediaService {
  constructor(
    private readonly db: DbProvider,
    private readonly files: FileStore | null,
    private readonly opts: MediaServiceOptions = {},
  ) {}

  private async today(userId: string): Promise<string> {
    if (this.opts.todayOf) {
      try {
        return await this.opts.todayOf(userId);
      } catch {
        /* 서버 시간대로 */
      }
    }
    return localToday();
  }

  // ── 추천 분류 ───────────────────────────────────────────────────

  /** 처음 한 번만 기본 분류(TOP Pick · Middle Pick · HOT)를 넣는다 — 다 지워도 다시 생기지 않음 */
  private async ensureCategories(db: DbProvider, userId: string): Promise<void> {
    const state = await db.query('SELECT categories_seeded_at FROM media_user_state WHERE user_id = $1', [userId]);
    if (state.length > 0) return;
    const at = nowIso();
    let order = 0;
    for (const c of DEFAULT_CATEGORIES) {
      await db.query(
        `INSERT INTO media_categories (id, user_id, name, color, sort_order, created_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, name) DO NOTHING`,
        [randomUUID(), userId, c.name, c.color, order++, at],
      );
    }
    await db.query(
      'INSERT INTO media_user_state (user_id, categories_seeded_at) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING',
      [userId, at],
    );
  }

  async listCategories(userId: string): Promise<MediaCategory[]> {
    await this.ensureCategories(this.db, userId);
    const rows = await this.db.query(
      'SELECT id, name, color, sort_order FROM media_categories WHERE user_id = $1 ORDER BY sort_order, name',
      [userId],
    );
    return rows.map(toCategory);
  }

  async createCategory(userId: string, input: { name: string; color?: string | null; sortOrder?: number }): Promise<MediaCategory> {
    await this.ensureCategories(this.db, userId);
    const existing = await this.db.query('SELECT id FROM media_categories WHERE user_id = $1 AND name = $2', [userId, input.name]);
    if (existing.length > 0) throw new MediaError(409, 'CATEGORY_EXISTS', `이미 있는 카테고리입니다: ${input.name}`);
    const max = await this.db.query<{ m: unknown }>('SELECT MAX(sort_order) AS m FROM media_categories WHERE user_id = $1', [userId]);
    const id = randomUUID();
    await this.db.query(
      'INSERT INTO media_categories (id, user_id, name, color, sort_order, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, userId, input.name, input.color ?? null, input.sortOrder ?? (int(max[0]?.m) ?? -1) + 1, nowIso()],
    );
    return { id, name: input.name, color: input.color ?? null, sortOrder: input.sortOrder ?? (int(max[0]?.m) ?? -1) + 1 };
  }

  async updateCategory(
    userId: string,
    id: string,
    input: { name?: string; color?: string | null; sortOrder?: number },
  ): Promise<MediaCategory | null> {
    const rows = await this.db.query('SELECT id, name, color, sort_order FROM media_categories WHERE id = $1 AND user_id = $2', [id, userId]);
    if (rows.length === 0) return null;
    const cur = toCategory(rows[0]!);
    if (input.name !== undefined && input.name !== cur.name) {
      const clash = await this.db.query('SELECT id FROM media_categories WHERE user_id = $1 AND name = $2', [userId, input.name]);
      if (clash.length > 0) throw new MediaError(409, 'CATEGORY_EXISTS', `이미 있는 카테고리입니다: ${input.name}`);
    }
    const next = {
      name: input.name ?? cur.name,
      color: input.color === undefined ? cur.color : input.color,
      sortOrder: input.sortOrder ?? cur.sortOrder,
    };
    await this.db.query('UPDATE media_categories SET name = $1, color = $2, sort_order = $3 WHERE id = $4 AND user_id = $5', [
      next.name,
      next.color,
      next.sortOrder,
      id,
      userId,
    ]);
    return { id, ...next };
  }

  /** 분류를 지우면 작품에서 그 분류만 빠진다 (작품·후기는 그대로) */
  async deleteCategory(userId: string, id: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const rows = await tx.query('SELECT id FROM media_categories WHERE id = $1 AND user_id = $2', [id, userId]);
      if (rows.length === 0) return false;
      await tx.query('DELETE FROM media_work_categories WHERE category_id = $1', [id]);
      await tx.query('DELETE FROM media_categories WHERE id = $1 AND user_id = $2', [id, userId]);
      return true;
    });
  }

  private async checkCategoryIds(db: DbProvider, userId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const rows = await db.query<{ id: string }>('SELECT id FROM media_categories WHERE user_id = $1', [userId]);
    const mine = new Set(rows.map((r) => String(r.id)));
    for (const id of ids) {
      if (!mine.has(id)) throw new MediaError(400, 'UNKNOWN_CATEGORY', '없는 카테고리입니다.');
    }
  }

  private async setWorkCategories(db: DbProvider, workId: string, ids: string[]): Promise<void> {
    await db.query('DELETE FROM media_work_categories WHERE work_id = $1', [workId]);
    for (const cid of [...new Set(ids)]) {
      await db.query('INSERT INTO media_work_categories (work_id, category_id) VALUES ($1, $2)', [workId, cid]);
    }
  }

  // ── 작품 ────────────────────────────────────────────────────────

  private async workRow(db: DbProvider, userId: string, workId: string): Promise<Row | null> {
    const rows = await db.query('SELECT * FROM media_works WHERE id = $1 AND user_id = $2', [workId, userId]);
    return rows[0] ?? null;
  }

  /** 제목·별칭·항목 제목으로 search_key 다시 만들기 */
  private async refreshSearchKey(db: DbProvider, workId: string): Promise<void> {
    const w = await db.query('SELECT title_ko, title_ja, title_en, aliases FROM media_works WHERE id = $1', [workId]);
    if (w.length === 0) return;
    const e = await db.query<{ title: string | null }>('SELECT title FROM media_entries WHERE work_id = $1', [workId]);
    const key = buildSearchKey([
      str(w[0]!['title_ko']),
      str(w[0]!['title_ja']),
      str(w[0]!['title_en']),
      ...jsonList(w[0]!['aliases']),
      ...e.map((r) => str(r.title)),
    ]);
    await db.query('UPDATE media_works SET search_key = $1 WHERE id = $2', [key, workId]);
  }

  private async touchWork(db: DbProvider, workId: string): Promise<void> {
    await db.query('UPDATE media_works SET updated_at = $1 WHERE id = $2', [nowIso(), workId]);
  }

  async createWork(userId: string, input: WorkInput): Promise<MediaWorkDetail> {
    const id = randomUUID();
    await this.db.transaction(async (tx) => {
      await this.ensureCategories(tx, userId);
      await this.checkCategoryIds(tx, userId, input.categoryIds ?? []);
      const at = nowIso();
      await tx.query(
        `INSERT INTO media_works (id, user_id, kind, title_ko, title_ja, title_en, aliases, tags, memo, source_ref, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
        [
          id,
          userId,
          input.kind,
          input.titleKo ?? null,
          input.titleJa ?? null,
          input.titleEn ?? null,
          JSON.stringify(input.aliases ?? []),
          JSON.stringify(input.tags ?? []),
          input.memo ?? null,
          input.sourceRef ?? null,
          at,
        ],
      );
      await this.setWorkCategories(tx, id, input.categoryIds ?? []);
      const entries =
        input.entries && input.entries.length > 0
          ? input.entries
          : [input.kind === 'movie' ? { entryType: 'movie' as const, label: '영화' } : { entryType: 'season' as const, seqNumber: 1, label: '1기' }];
      let order = 0;
      for (const e of entries) await this.insertEntry(tx, userId, id, { ...e, sortOrder: e.sortOrder ?? order++ });
      if (input.review) await this.insertReview(tx, userId, id, { body: input.review }, at, at);
      await this.refreshSearchKey(tx, id);
    });
    return (await this.getWork(userId, id))!;
  }

  async updateWork(userId: string, workId: string, input: Partial<Omit<WorkInput, 'entries'>>): Promise<MediaWorkDetail | null> {
    const ok = await this.db.transaction(async (tx) => {
      const row = await this.workRow(tx, userId, workId);
      if (!row) return false;
      const next = {
        kind: input.kind ?? String(row['kind']),
        titleKo: input.titleKo === undefined ? str(row['title_ko']) : input.titleKo,
        titleJa: input.titleJa === undefined ? str(row['title_ja']) : input.titleJa,
        titleEn: input.titleEn === undefined ? str(row['title_en']) : input.titleEn,
        aliases: input.aliases === undefined ? jsonList(row['aliases']) : input.aliases,
        tags: input.tags === undefined ? jsonList(row['tags']) : input.tags,
        memo: input.memo === undefined ? str(row['memo']) : input.memo,
      };
      if (!next.titleKo && !next.titleJa && !next.titleEn) throw new MediaError(400, 'TITLE_REQUIRED', '제목을 하나 이상 적어 주세요.');
      await tx.query(
        `UPDATE media_works SET kind = $1, title_ko = $2, title_ja = $3, title_en = $4, aliases = $5, tags = $6, memo = $7, updated_at = $8
         WHERE id = $9 AND user_id = $10`,
        [next.kind, next.titleKo, next.titleJa, next.titleEn, JSON.stringify(next.aliases), JSON.stringify(next.tags), next.memo, nowIso(), workId, userId],
      );
      if (input.categoryIds !== undefined) {
        await this.checkCategoryIds(tx, userId, input.categoryIds);
        await this.setWorkCategories(tx, workId, input.categoryIds);
      }
      await this.refreshSearchKey(tx, workId);
      return true;
    });
    return ok ? this.getWork(userId, workId) : null;
  }

  /** 작품을 지우면 항목·회차·후기·소장·링크도 함께 지운다(도서는 작품 없이 남김). 포스터 파일은 DB를 지운 뒤 지운다. */
  async deleteWork(userId: string, workId: string): Promise<boolean> {
    const refs = await this.db.transaction(async (tx) => {
      const row = await this.workRow(tx, userId, workId);
      if (!row) return undefined;
      const entryIds = (await tx.query<{ id: string }>('SELECT id FROM media_entries WHERE work_id = $1', [workId])).map((r) => String(r.id));
      await tx.query('UPDATE media_books SET work_id = NULL WHERE work_id = $1', [workId]);
      const info = await infoRow(tx, userId, workId);
      const series = await dropSeries(tx, workId);
      for (const t of ['media_work_info', 'media_links', 'media_owned', 'media_reviews', 'media_work_categories']) {
        await tx.query(`DELETE FROM ${t} WHERE work_id = $1`, [workId]);
      }
      for (const eid of entryIds) {
        await tx.query('DELETE FROM media_progress_log WHERE entry_id = $1', [eid]);
        await tx.query('DELETE FROM media_watch_runs WHERE entry_id = $1', [eid]);
      }
      await tx.query('DELETE FROM media_entries WHERE work_id = $1', [workId]);
      await tx.query('DELETE FROM media_works WHERE id = $1 AND user_id = $2', [workId, userId]);
      return [str(row['poster_ref']), str(info?.['poster_ref']), ...series];
    });
    if (refs === undefined) return false;
    for (const ref of refs) await removeImage(this.files, ref);
    return true;
  }

  async getWork(userId: string, workId: string): Promise<MediaWorkDetail | null> {
    const row = await this.workRow(this.db, userId, workId);
    if (!row) return null;
    const [summary] = await this.summaries(userId, [row]);
    const reviews = await this.db.query(
      'SELECT * FROM media_reviews WHERE work_id = $1 AND user_id = $2 ORDER BY created_at, id',
      [workId, userId],
    );
    const owned = await this.db.query('SELECT * FROM media_owned WHERE work_id = $1 AND user_id = $2 ORDER BY created_at, id', [workId, userId]);
    const links = await this.db.query(
      'SELECT * FROM media_links WHERE work_id = $1 AND user_id = $2 ORDER BY sort_order, created_at, id',
      [workId, userId],
    );
    const info = await infoRow(this.db, userId, workId);
    return { ...summary!, info: info ? await toInfo(this.db, info) : null, reviews: reviews.map(toReview), owned: owned.map(toOwned), links: links.map(toLink) };
  }

  /** 목록: 제목·별칭 검색(띄어쓰기·대소문자 무시), 상태(항목 하나라도), 종류, 분류, 태그 */
  async listWorks(userId: string, filter: ListFilter = {}): Promise<MediaWorkSummary[]> {
    const params: unknown[] = [userId];
    let where = 'user_id = $1';
    const q = normalizeSearch(filter.q);
    if (filter.q && filter.q.trim() !== '' && q === '') return []; // 기호만 적은 검색어
    if (q) {
      params.push(`%${q}%`);
      const byKey = `search_key LIKE $${params.length}`;
      const linked = filter.matchInfo ? await worksByInfoTitle(this.db, userId, q) : [];
      where += linked.length > 0 ? ` AND (${byKey} OR id IN (${linked.map((id) => `$${params.push(id)}`).join(', ')}))` : ` AND ${byKey}`;
    }
    if (filter.kind) {
      params.push(filter.kind);
      where += ` AND kind = $${params.length}`;
    }
    const rows = await this.db.query(`SELECT * FROM media_works WHERE ${where} ORDER BY id`, params);
    let list = await this.summaries(userId, rows);
    if (filter.status) list = list.filter((w) => w.entries.some((e) => e.status === filter.status));
    if (filter.category) list = list.filter((w) => w.categoryIds.includes(filter.category!));
    if (filter.tag) {
      const t = normalizeSearch(filter.tag);
      list = list.filter((w) => w.tags.some((x) => normalizeSearch(x) === t));
    }
    return sortWorks(list, filter.sort ?? 'updated');
  }

  /** 작품 행들 → 목록 줄 (항목·회차·분류·개수를 한 번에 읽어서 붙임) */
  private async summaries(userId: string, workRows: Row[]): Promise<MediaWorkSummary[]> {
    if (workRows.length === 0) return [];
    const ids = new Set(workRows.map((r) => String(r['id'])));
    // 작품 하나(상세)면 그 작품 것만, 여러 개(목록)면 사용자 것 전부를 한 번에 읽는다
    const single = workRows.length === 1 ? String(workRows[0]!['id']) : null;
    const scope = single ? ' AND work_id = $2' : '';
    const p = single ? [userId, single] : [userId];
    const entryRows = await this.db.query(
      `SELECT * FROM media_entries WHERE user_id = $1${scope} ORDER BY sort_order, seq_number, created_at, id`,
      p,
    );
    const entries = await this.entriesWithRuns(userId, entryRows.filter((r) => ids.has(String(r['work_id']))), single);
    const cats = await this.db.query<{ work_id: string; category_id: string }>(
      `SELECT wc.work_id, wc.category_id FROM media_work_categories wc
         JOIN media_categories c ON c.id = wc.category_id
        WHERE c.user_id = $1 ORDER BY c.sort_order, c.name`,
      [userId],
    );
    const reviewRows = await this.db.query<{ work_id: string }>(`SELECT work_id FROM media_reviews WHERE user_id = $1${scope}`, p);
    const ownedRows = await this.db.query<{ work_id: string; owned: unknown }>(
      `SELECT work_id, owned FROM media_owned WHERE user_id = $1${scope}`,
      p,
    );
    const books = await readBooks(this.db, userId, single ? { workId: single } : {});
    const infos = await infoBriefs(this.db, userId);
    const count = (list: { work_id: string }[], id: string) => list.filter((r) => String(r.work_id) === id).length;
    return workRows.map((r) => {
      const id = String(r['id']);
      const info = infos.get(id);
      return {
        ...toWork(
          r,
          cats.filter((c) => String(c.work_id) === id).map((c) => String(c.category_id)),
          info?.posterRef ?? null,
        ),
        entries: entries.filter((e) => e.workId === id),
        infoBrief: info ? { provider: info.provider, originalTitle: info.originalTitle, year: info.year, streaming: info.streaming } : null,
        reviewCount: count(reviewRows, id),
        ownedCount: ownedRows.filter((o) => String(o.work_id) === id && bool(o.owned)).length,
        books: books.filter((b) => b.workId === id),
      };
    });
  }

  // ── 항목 ────────────────────────────────────────────────────────

  private async entriesWithRuns(userId: string, entryRows: Row[], workId: string | null = null): Promise<MediaEntry[]> {
    if (entryRows.length === 0) return [];
    const single = entryRows.length === 1 ? String(entryRows[0]!['id']) : null;
    const scope = single
      ? ' AND entry_id = $2'
      : workId
        ? ' AND entry_id IN (SELECT id FROM media_entries WHERE work_id = $2)'
        : '';
    const p = single ? [userId, single] : workId ? [userId, workId] : [userId];
    const runs = (await this.db.query(`SELECT * FROM media_watch_runs WHERE user_id = $1${scope} ORDER BY run_number`, p)).map(toRun);
    const logs = (
      await this.db.query(`SELECT * FROM media_progress_log WHERE user_id = $1${scope} AND undone_at IS NULL ORDER BY seq DESC`, p)
    ).map(toLog);
    const pairs = await pairsByEntry(this.db, userId, single ? String(entryRows[0]!['work_id']) : workId);
    return entryRows.map((r) => {
      const id = String(r['id']);
      const myRuns = runs.filter((x) => x.entryId === id);
      const status = String(r['status']) as WatchStatus;
      const last = logs.find((l) => l.entryId === id) ?? null;
      const current: ProgressState = { entryStatus: status, run: snapOf(myRuns[myRuns.length - 1] ?? null) };
      return {
        id,
        workId: String(r['work_id']),
        entryType: String(r['entry_type']) as EntryType,
        seqNumber: int(r['seq_number']),
        label: str(r['label']),
        title: str(r['title']),
        totalEpisodes: int(r['total_episodes']),
        status,
        sortOrder: Number(r['sort_order'] ?? 0),
        memo: str(r['memo']),
        sourceRef: str(r['source_ref']),
        runs: myRuns,
        completedCount: myRuns.filter((x) => x.status === 'completed').length,
        series: pairs.get(id) ?? null,
        // 지금 상태가 그 기록 직후와 같을 때만 되돌리기를 보여 준다
        lastAction:
          last && sameState(stripSummary(last.after), current)
            ? { id: last.id, action: last.action, summary: last.after.summary ?? '', createdAt: last.createdAt }
            : null,
        createdAt: iso(r['created_at']),
        updatedAt: iso(r['updated_at']),
      };
    });
  }

  private async entryRow(db: DbProvider, userId: string, entryId: string): Promise<Row | null> {
    const rows = await db.query('SELECT * FROM media_entries WHERE id = $1 AND user_id = $2', [entryId, userId]);
    return rows[0] ?? null;
  }

  async getEntry(userId: string, entryId: string): Promise<MediaEntry | null> {
    const row = await this.entryRow(this.db, userId, entryId);
    if (!row) return null;
    return (await this.entriesWithRuns(userId, [row]))[0] ?? null;
  }

  /** 새 항목. 처음 상태가 시청 중·완료·보류면 1회차를 만든다 — 날짜·화수는 모르므로 비워 둠(미상) */
  private async insertEntry(db: DbProvider, userId: string, workId: string, e: EntryInput): Promise<string> {
    const id = randomUUID();
    const at = nowIso();
    const status = e.status ?? 'planned';
    await db.query(
      `INSERT INTO media_entries (id, user_id, work_id, entry_type, seq_number, label, title, total_episodes, status, sort_order, memo, source_ref, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
      [
        id,
        userId,
        workId,
        e.entryType,
        e.seqNumber ?? null,
        e.label ?? null,
        e.title ?? null,
        e.totalEpisodes ?? null,
        status,
        e.sortOrder ?? 0,
        e.memo ?? null,
        e.sourceRef ?? null,
        at,
      ],
    );
    if (e.runs) {
      let n = 0;
      for (const r of e.runs) {
        await db.query(
          `INSERT INTO media_watch_runs (id, user_id, entry_id, run_number, status, started_on, finished_on, start_episode, last_episode, memo, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
          [randomUUID(), userId, id, ++n, r.status ?? 'completed', r.startedOn ?? null, r.finishedOn ?? null, r.startEpisode ?? null, r.lastEpisode ?? null, r.memo ?? null, at],
        );
      }
      return id;
    }
    const runStatus: RunStatus | null =
      status === 'watching' ? 'watching' : status === 'completed' || status === 'waiting_sequel' ? 'completed' : status === 'on_hold' ? 'on_hold' : null;
    if (runStatus) {
      await db.query(
        `INSERT INTO media_watch_runs (id, user_id, entry_id, run_number, status, started_on, finished_on, last_episode, created_at, updated_at)
         VALUES ($1, $2, $3, 1, $4, NULL, NULL, NULL, $5, $5)`,
        [randomUUID(), userId, id, runStatus, at],
      );
    }
    return id;
  }

  /** seriesKeys: 시리즈 구성의 카드에서 만들 때 그 작품의 번호들 */
  async addEntry(userId: string, workId: string, input: EntryInput, seriesKeys: string[] | null = null): Promise<MediaEntry | null> {
    const id = await this.db.transaction(async (tx) => {
      if (!(await this.workRow(tx, userId, workId))) return null;
      let sortOrder = input.sortOrder;
      if (sortOrder === undefined) {
        const m = await tx.query<{ m: unknown }>('SELECT MAX(sort_order) AS m FROM media_entries WHERE work_id = $1', [workId]);
        sortOrder = (int(m[0]?.m) ?? -1) + 1;
      }
      const eid = await this.insertEntry(tx, userId, workId, { ...input, sortOrder });
      if (seriesKeys) await setPair(tx, userId, workId, eid, seriesKeys);
      await syncPairs(tx, userId, workId);
      await this.refreshSearchKey(tx, workId);
      await this.touchWork(tx, workId);
      return eid;
    });
    return id ? this.getEntry(userId, id) : null;
  }

  async updateEntry(userId: string, entryId: string, input: Omit<Partial<EntryInput>, 'status'>): Promise<MediaEntry | null> {
    const ok = await this.db.transaction(async (tx) => {
      const row = await this.entryRow(tx, userId, entryId);
      if (!row) return false;
      const pick = <T>(v: T | undefined, col: string, conv: (x: unknown) => T): T => (v === undefined ? conv(row[col]) : v);
      await tx.query(
        `UPDATE media_entries SET entry_type = $1, seq_number = $2, label = $3, title = $4, total_episodes = $5, sort_order = $6, memo = $7, updated_at = $8
         WHERE id = $9 AND user_id = $10`,
        [
          pick(input.entryType, 'entry_type', (x) => String(x) as EntryType),
          pick(input.seqNumber, 'seq_number', int),
          pick(input.label, 'label', str),
          pick(input.title, 'title', str),
          pick(input.totalEpisodes, 'total_episodes', int),
          pick(input.sortOrder, 'sort_order', (x) => Number(x ?? 0)),
          pick(input.memo, 'memo', str),
          nowIso(),
          entryId,
          userId,
        ],
      );
      await forgetAutoPair(tx, entryId);
      await syncPairs(tx, userId, String(row['work_id']));
      await this.refreshSearchKey(tx, String(row['work_id']));
      await this.touchWork(tx, String(row['work_id']));
      return true;
    });
    return ok ? this.getEntry(userId, entryId) : null;
  }

  /** 항목을 지우면 회차·되돌리기 기록도 지운다. 그 항목에 붙은 후기·소장·링크는 작품 전체 것으로 남긴다. */
  async deleteEntry(userId: string, entryId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const row = await this.entryRow(tx, userId, entryId);
      if (!row) return false;
      for (const t of ['media_reviews', 'media_owned', 'media_links']) {
        await tx.query(`UPDATE ${t} SET entry_id = NULL WHERE entry_id = $1`, [entryId]);
      }
      await tx.query('DELETE FROM media_progress_log WHERE entry_id = $1', [entryId]);
      await tx.query('DELETE FROM media_watch_runs WHERE entry_id = $1', [entryId]);
      await tx.query('DELETE FROM media_series_pairs WHERE entry_id = $1', [entryId]);
      await tx.query('DELETE FROM media_entries WHERE id = $1 AND user_id = $2', [entryId, userId]);
      await syncPairs(tx, userId, String(row['work_id']));
      await this.refreshSearchKey(tx, String(row['work_id']));
      await this.touchWork(tx, String(row['work_id']));
      return true;
    });
  }

  // ── 빠른 기록: 다음 화 · 상태 · 다시 보기 · 되돌리기 ─────────────────

  private async runsOf(db: DbProvider, entryId: string): Promise<WatchRun[]> {
    return (await db.query('SELECT * FROM media_watch_runs WHERE entry_id = $1 ORDER BY run_number', [entryId])).map(toRun);
  }

  /** 빠른 기록이 바꾸는 칸만 쓴다 — 시작 화수는 빠른 기록·되돌리기로 바뀌지 않음 */
  private async writeRun(db: DbProvider, run: RunSnap): Promise<void> {
    await db.query(
      'UPDATE media_watch_runs SET status = $1, last_episode = $2, started_on = $3, finished_on = $4, updated_at = $5 WHERE id = $6',
      [run.status, run.lastEpisode, run.startedOn, run.finishedOn, nowIso(), run.id],
    );
  }

  private async createRun(db: DbProvider, userId: string, entryId: string, runNumber: number, snap: Omit<RunSnap, 'id'>, startEpisode: number | null = null): Promise<RunSnap> {
    const id = randomUUID();
    const at = nowIso();
    await db.query(
      `INSERT INTO media_watch_runs (id, user_id, entry_id, run_number, status, started_on, finished_on, last_episode, start_episode, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [id, userId, entryId, runNumber, snap.status, snap.startedOn, snap.finishedOn, snap.lastEpisode, startEpisode, at],
    );
    return { id, ...snap };
  }

  /**
   * 빠른 기록 하나를 한 트랜잭션으로: 지금 상태 읽기 → change() 가 새 상태를 정함 → 쓰기 → 전·후 기록.
   * change() 는 { status, run, created, summary, message } 를 돌려준다.
   */
  private async progress(
    userId: string,
    entryId: string,
    action: ProgressAction['action'],
    change: (ctx: {
      tx: DbProvider;
      entry: Row;
      runs: WatchRun[];
      latest: WatchRun | null;
      today: string;
    }) => Promise<{ status: WatchStatus; run: RunSnap | null; createdRunId?: string | null; summary: string; message: string }>,
  ): Promise<ProgressResult> {
    const today = await this.today(userId);
    const message = await this.db.transaction(async (tx) => {
      const entry = await this.entryRow(tx, userId, entryId);
      if (!entry) throw new MediaError(404, 'NOT_FOUND', '항목을 찾을 수 없습니다.');
      const runs = await this.runsOf(tx, entryId);
      const latest = runs[runs.length - 1] ?? null;
      const before: ProgressState = { entryStatus: String(entry['status']) as WatchStatus, run: snapOf(latest) };
      const out = await change({ tx, entry, runs, latest, today });
      if (out.run && !out.createdRunId) await this.writeRun(tx, out.run);
      const at = nowIso();
      await tx.query('UPDATE media_entries SET status = $1, updated_at = $2 WHERE id = $3', [out.status, at, entryId]);
      await this.touchWork(tx, String(entry['work_id']));
      const after: ProgressState = { entryStatus: out.status, run: out.run };
      const seqRow = await tx.query<{ m: unknown }>('SELECT MAX(seq) AS m FROM media_progress_log WHERE entry_id = $1', [entryId]);
      const seq = (int(seqRow[0]?.m) ?? 0) + 1;
      await tx.query(
        `INSERT INTO media_progress_log (id, user_id, entry_id, seq, action, before_state, after_state, created_run_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [randomUUID(), userId, entryId, seq, action, JSON.stringify(before), JSON.stringify({ ...after, summary: out.summary }), out.createdRunId ?? null, at],
      );
      await tx.query('DELETE FROM media_progress_log WHERE entry_id = $1 AND seq <= $2', [entryId, seq - LOG_KEEP]);
      return out.message;
    });
    return { entry: (await this.getEntry(userId, entryId))!, message };
  }

  /** 다음 화 한 번 — 처음이면 시작 화수(없으면 1화), 마지막 화면 그 회차를 완료로 */
  async nextEpisode(userId: string, entryId: string, date?: string | null): Promise<ProgressResult> {
    return this.progress(userId, entryId, 'next_episode', async ({ tx, entry, latest, today }) => {
      const day = date === undefined ? today : date;
      const total = int(entry['total_episodes']);
      let run: RunSnap;
      let createdRunId: string | null = null;
      if (!latest) {
        run = await this.createRun(tx, userId, entryId, 1, { status: 'watching', lastEpisode: 0, startedOn: day, finishedOn: null });
        createdRunId = run.id;
      } else if (latest.status === 'completed' || latest.status === 'stopped') {
        throw new MediaError(409, 'NEED_REWATCH', `${latest.runNumber}회차는 끝났습니다. 다시 보려면 "다시 보기"를 누르세요.`);
      } else {
        run = { ...snapOf(latest)!, status: 'watching' };
      }
      const start = latest?.startEpisode ?? null;
      const ep = Math.max((run.lastEpisode ?? 0) + 1, start ?? 1);
      if (total !== null && start !== null) checkStart(entry, start, null); // 나중에 전체 화수를 줄인 경우
      if (total != null && ep > total) {
        throw new MediaError(409, 'ALREADY_LAST', `마지막 화(${total}화)까지 기록돼 있습니다.`);
      }
      run = { ...run, lastEpisode: ep, startedOn: run.startedOn ?? (createdRunId ? day : null) };
      if (createdRunId) await this.writeRun(tx, run);
      if (total != null && ep === total) {
        run = { ...run, status: 'completed', finishedOn: day };
        if (createdRunId) await this.writeRun(tx, run);
        return { status: 'completed', run, createdRunId, summary: `${ep}화 기록 · 완료`, message: `${ep}화(마지막 화)까지 봤습니다 — 완료로 바꿨습니다.` };
      }
      return { status: 'watching', run, createdRunId, summary: `${ep}화 기록`, message: start === null ? `${ep}화까지 봤습니다.` : ep === start ? `${ep}화를 봤습니다.` : `${start}~${ep}화를 봤습니다.` };
    });
  }

  /**
   * 상태 바꾸기. date: 시작(시청 중)·완료 날짜 — 안 주면 오늘, null 이면 미상.
   * - 시청 중: 진행 중 회차를 이어 감 / 끝난 회차뿐이면 새 회차(재시청) / 회차가 없으면 1회차.
   *   startEpisode 는 새 회차에만 — 이미 있는 회차의 시작 화수는 updateRun 으로 고친다
   * - 완료: 진행 중 회차를 완료(마지막 화 = 전체 화수) / 회차가 없으면 완료한 1회차
   * - 보류: 진행 중 회차를 보류
   * - 예정·후속작 대기: 항목 상태만 (회차는 그대로 — 지난 완료 기록 보존)
   */
  async setStatus(userId: string, entryId: string, status: WatchStatus, date?: string | null, startEpisode: number | null = null): Promise<ProgressResult> {
    return this.progress(userId, entryId, 'set_status', async ({ tx, entry, latest, today }) => {
      const day = date === undefined ? today : date;
      const total = int(entry['total_episodes']);
      const open = latest && (latest.status === 'watching' || latest.status === 'on_hold') ? snapOf(latest)! : null;
      if (startEpisode !== null) {
        if (status !== 'watching') throw new MediaError(400, 'NO_START_EPISODE', '시작 화수는 시청을 시작할 때만 정할 수 있습니다.');
        if (open) throw new MediaError(409, 'ALREADY_WATCHING', `${latest!.runNumber}회차를 보는 중입니다. 시작 화수는 회차 고치기에서 바꿔 주세요.`);
        checkStart(entry, startEpisode, null);
      }
      if (status === 'watching') {
        if (open) return { status, run: { ...open, status: 'watching' }, summary: `${STATUS_TO[status]} 바꿈`, message: `${STATUS_TO[status]} 바꿨습니다.` };
        const n = latest ? latest.runNumber + 1 : 1;
        const run = await this.createRun(tx, userId, entryId, n, { status: 'watching', lastEpisode: 0, startedOn: day, finishedOn: null }, startEpisode);
        const from = startEpisode === null ? '' : ` (${startEpisode}화부터)`;
        return {
          status,
          run,
          createdRunId: run.id,
          summary: `${n > 1 ? `${n}회차 시작` : '시청 시작'}${from}`,
          message: n > 1 ? `${n}회차(재시청)를 시작했습니다${from}. 지난 회차 기록은 그대로입니다.` : `시청을 시작했습니다${from}.`,
        };
      }
      if (status === 'completed') {
        if (open) {
          const run: RunSnap = { ...open, status: 'completed', finishedOn: day, lastEpisode: total ?? open.lastEpisode };
          const n = latest?.runNumber ?? 1;
          return { status, run, summary: '완료로 바꿈', message: n > 1 ? `${n}회차(재시청)를 완료로 바꿨습니다.` : '완료로 바꿨습니다.' };
        }
        if (!latest) {
          const run = await this.createRun(tx, userId, entryId, 1, { status: 'completed', lastEpisode: total, startedOn: null, finishedOn: day });
          return { status, run, createdRunId: run.id, summary: '완료로 바꿈', message: '완료로 기록했습니다.' };
        }
        return { status, run: snapOf(latest), summary: '완료로 바꿈', message: '완료로 바꿨습니다.' };
      }
      if (status === 'on_hold') {
        return {
          status,
          run: open ? { ...open, status: 'on_hold' } : snapOf(latest),
          summary: '보류로 바꿈',
          message: '보류로 바꿨습니다. 본 화수는 그대로입니다.',
        };
      }
      return { status, run: snapOf(latest), summary: `${STATUS_TO[status]} 바꿈`, message: `${STATUS_TO[status]} 바꿨습니다.` };
    });
  }

  /** 다시 보기: 끝난 회차는 그대로 두고 새 회차를 시작 */
  async startRewatch(userId: string, entryId: string, date?: string | null): Promise<ProgressResult> {
    return this.progress(userId, entryId, 'rewatch', async ({ tx, latest, today }) => {
      const day = date === undefined ? today : date;
      if (!latest) throw new MediaError(409, 'NOTHING_TO_REWATCH', '아직 본 기록이 없습니다. "다음 화"나 "시청 중"으로 시작하세요.');
      if (latest.status === 'watching' || latest.status === 'on_hold') {
        throw new MediaError(409, 'ALREADY_WATCHING', `${latest.runNumber}회차를 보는 중입니다.`);
      }
      const n = latest.runNumber + 1;
      const run = await this.createRun(tx, userId, entryId, n, { status: 'watching', lastEpisode: 0, startedOn: day, finishedOn: null });
      return {
        status: 'watching',
        run,
        createdRunId: run.id,
        summary: `${n}회차 시작`,
        message: `${n}회차(재시청)를 시작했습니다. 지난 회차 기록은 그대로입니다.`,
      };
    });
  }

  /** 마지막 빠른 기록 되돌리기 (여러 번 누르면 하나씩 더 앞으로) */
  async undo(userId: string, entryId: string): Promise<ProgressResult> {
    const message = await this.db.transaction(async (tx) => {
      const entry = await this.entryRow(tx, userId, entryId);
      if (!entry) throw new MediaError(404, 'NOT_FOUND', '항목을 찾을 수 없습니다.');
      const logs = (
        await tx.query('SELECT * FROM media_progress_log WHERE entry_id = $1 AND undone_at IS NULL ORDER BY seq DESC LIMIT 1', [entryId])
      ).map(toLog);
      const log = logs[0];
      if (!log) throw new MediaError(409, 'NOTHING_TO_UNDO', '되돌릴 기록이 없습니다.');
      const runs = await this.runsOf(tx, entryId);
      const current: ProgressState = { entryStatus: String(entry['status']) as WatchStatus, run: snapOf(runs[runs.length - 1] ?? null) };
      if (!sameState(stripSummary(log.after), current)) {
        throw new MediaError(409, 'UNDO_STALE', '그 뒤에 기록을 직접 고쳐서 되돌릴 수 없습니다. 회차 기록에서 고쳐 주세요.');
      }
      if (log.createdRunId) await tx.query('DELETE FROM media_watch_runs WHERE id = $1 AND entry_id = $2', [log.createdRunId, entryId]);
      const back = log.before.run;
      if (back && back.id !== log.createdRunId) {
        // 그 사이 시작 화수를 정했으면 그 아래로 내려가지 않고 "아직 안 봄"으로
        const start = runs.find((r) => r.id === back.id)?.startEpisode ?? null;
        const below = start !== null && back.lastEpisode !== null && back.lastEpisode < start;
        await this.writeRun(tx, below ? { ...back, lastEpisode: 0 } : back);
      }
      const at = nowIso();
      // 되돌아갈 회차를 그 사이 직접 지워 하나도 안 남았으면 예전 상태(완료 등)가 아니라 "예정"
      const lost = log.before.run !== null && (await this.runsOf(tx, entryId)).length === 0;
      await tx.query('UPDATE media_entries SET status = $1, updated_at = $2 WHERE id = $3', [lost ? 'planned' : log.before.entryStatus, at, entryId]);
      await tx.query('UPDATE media_progress_log SET undone_at = $1 WHERE id = $2', [at, log.id]);
      await this.touchWork(tx, String(entry['work_id']));
      return `되돌렸습니다: ${log.after.summary ?? '마지막 기록'}`;
    });
    return { entry: (await this.getEntry(userId, entryId))!, message };
  }

  // ── 회차 직접 고치기 (날짜·화수·메모 — 지난 시청 기록 넣기 포함) ─────────

  private async runRow(db: DbProvider, userId: string, runId: string): Promise<Row | null> {
    const rows = await db.query('SELECT * FROM media_watch_runs WHERE id = $1 AND user_id = $2', [runId, userId]);
    return rows[0] ?? null;
  }

  /**
   * 지난 회차 넣기 (예: 예전에 한 번 봤음 — 날짜는 모르면 비워 둠). 회차 번호는 맨 뒤.
   * 지금 보고 있는 회차가 있으면 끝난 기록은 그 앞에 — 맨 뒤 회차가 "지금"이라, 뒤에 넣으면 보던 회차가 가려진다.
   */
  async addRun(userId: string, entryId: string, input: RunInput & { status: RunStatus }): Promise<MediaEntry | null> {
    const ok = await this.db.transaction(async (tx) => {
      const entry = await this.entryRow(tx, userId, entryId);
      if (!entry) return false;
      checkStart(entry, input.startEpisode ?? null, input.lastEpisode ?? null);
      checkDates(input.startedOn ?? null, input.finishedOn ?? null);
      const runs = await this.runsOf(tx, entryId);
      const latest = runs[runs.length - 1];
      const ended = input.status === 'completed' || input.status === 'stopped';
      const before = ended && (latest?.status === 'watching' || latest?.status === 'on_hold') ? latest : null;
      if (before) await tx.query('UPDATE media_watch_runs SET run_number = $1 WHERE id = $2', [before.runNumber + 1, before.id]);
      const run = await this.createRun(tx, userId, entryId, before?.runNumber ?? (latest?.runNumber ?? 0) + 1, {
        status: input.status,
        lastEpisode: input.lastEpisode ?? null,
        startedOn: input.startedOn ?? null,
        finishedOn: input.finishedOn ?? null,
      }, input.startEpisode ?? null);
      if (input.memo) await tx.query('UPDATE media_watch_runs SET memo = $1 WHERE id = $2', [input.memo, run.id]);
      // 아직 "예정"이던 항목에 본 기록을 넣으면 항목 상태도 그 회차를 따른다 (다른 상태는 사용자가 정한 대로 둠)
      if (String(entry['status']) === 'planned' && input.status !== 'stopped') {
        const next: WatchStatus = input.status === 'completed' ? 'completed' : input.status === 'on_hold' ? 'on_hold' : 'watching';
        await tx.query('UPDATE media_entries SET status = $1, updated_at = $2 WHERE id = $3', [next, nowIso(), entryId]);
      }
      await this.touchWork(tx, String(entry['work_id']));
      return true;
    });
    return ok ? this.getEntry(userId, entryId) : null;
  }

  async updateRun(userId: string, runId: string, input: RunInput): Promise<MediaEntry | null> {
    const entryId = await this.db.transaction(async (tx) => {
      const row = await this.runRow(tx, userId, runId);
      if (!row) return null;
      const cur = toRun(row);
      const startEpisode = input.startEpisode === undefined ? cur.startEpisode : input.startEpisode;
      const lastEpisode = input.lastEpisode === undefined ? cur.lastEpisode : input.lastEpisode;
      if (startEpisode !== cur.startEpisode || lastEpisode !== cur.lastEpisode) {
        checkStart((await this.entryRow(tx, userId, cur.entryId))!, startEpisode, lastEpisode);
      }
      // 예전에 그렇게 적힌 기록도 날짜를 건드리지 않으면 메모 등은 고칠 수 있게
      const startedOn = input.startedOn === undefined ? cur.startedOn : input.startedOn;
      const finishedOn = input.finishedOn === undefined ? cur.finishedOn : input.finishedOn;
      if (startedOn !== cur.startedOn || finishedOn !== cur.finishedOn) checkDates(startedOn, finishedOn);
      await tx.query(
        'UPDATE media_watch_runs SET status = $1, started_on = $2, finished_on = $3, start_episode = $4, last_episode = $5, memo = $6, updated_at = $7 WHERE id = $8',
        [
          input.status ?? cur.status,
          startedOn,
          finishedOn,
          startEpisode,
          lastEpisode,
          input.memo === undefined ? cur.memo : input.memo,
          nowIso(),
          runId,
        ],
      );
      return cur.entryId;
    });
    return entryId ? this.getEntry(userId, entryId) : null;
  }

  /** 회차 지우기 — 사용자가 직접 지울 때만 (빠른 기록·상태 바꾸기는 회차를 지우지 않음). 마지막 하나였으면 "예정"으로 */
  async deleteRun(userId: string, runId: string): Promise<MediaEntry | null> {
    const entryId = await this.db.transaction(async (tx) => {
      const row = await this.runRow(tx, userId, runId);
      if (!row) return null;
      const entryId = String(row['entry_id']);
      await tx.query('DELETE FROM media_watch_runs WHERE id = $1', [runId]);
      const entry = await this.entryRow(tx, userId, entryId);
      if (entry && String(entry['status']) !== 'planned' && (await this.runsOf(tx, entryId)).length === 0) {
        await tx.query('UPDATE media_entries SET status = $1, updated_at = $2 WHERE id = $3', ['planned', nowIso(), entryId]);
        await this.touchWork(tx, String(entry['work_id']));
      }
      return entryId;
    });
    return entryId ? this.getEntry(userId, entryId) : null;
  }

  // ── 후기 · 소장 · 링크 ─────────────────────────────────────────────

  /** 항목 ID가 같은 작품의 것인지 */
  private async checkEntryOfWork(db: DbProvider, userId: string, workId: string, entryId: string | null | undefined): Promise<void> {
    if (!entryId) return;
    const rows = await db.query('SELECT id FROM media_entries WHERE id = $1 AND work_id = $2 AND user_id = $3', [entryId, workId, userId]);
    if (rows.length === 0) throw new MediaError(400, 'UNKNOWN_ENTRY', '이 작품의 항목이 아닙니다.');
  }

  private async childRow(db: DbProvider, table: string, userId: string, id: string): Promise<Row | null> {
    const rows = await db.query(`SELECT * FROM ${table} WHERE id = $1 AND user_id = $2`, [id, userId]);
    return rows[0] ?? null;
  }

  private async insertReview(tx: DbProvider, userId: string, workId: string, input: ReviewInput & { sourceRef?: string | null }, at: string, editedAt: string | null): Promise<string> {
    const id = randomUUID();
    await tx.query(
      `INSERT INTO media_reviews (id, user_id, work_id, entry_id, body, memo, source_ref, user_edited_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
      [id, userId, workId, input.entryId ?? null, input.body ?? null, input.memo ?? null, input.sourceRef ?? null, editedAt, at],
    );
    return id;
  }

  async addReview(userId: string, workId: string, input: ReviewInput & { sourceRef?: string | null }, opts: { byUser?: boolean } = {}): Promise<MediaReview | null> {
    return this.db.transaction(async (tx) => {
      if (!(await this.workRow(tx, userId, workId))) return null;
      await this.checkEntryOfWork(tx, userId, workId, input.entryId);
      const at = nowIso();
      const id = await this.insertReview(tx, userId, workId, input, at, opts.byUser === false ? null : at);
      await this.touchWork(tx, workId);
      return toReview((await tx.query('SELECT * FROM media_reviews WHERE id = $1', [id]))[0]!);
    });
  }

  /** byUser: false = 가져오기가 바꿈 — "사용자가 고침" 표시를 하지 않는다 */
  async updateReview(userId: string, id: string, input: ReviewInput, opts: { byUser?: boolean } = {}): Promise<MediaReview | null> {
    return this.db.transaction(async (tx) => {
      const row = await this.childRow(tx, 'media_reviews', userId, id);
      if (!row) return null;
      const workId = String(row['work_id']);
      if (input.entryId !== undefined) await this.checkEntryOfWork(tx, userId, workId, input.entryId);
      const at = nowIso();
      await tx.query('UPDATE media_reviews SET entry_id = $1, body = $2, memo = $3, user_edited_at = $4, updated_at = $5 WHERE id = $6', [
        input.entryId === undefined ? str(row['entry_id']) : input.entryId,
        input.body === undefined ? str(row['body']) : input.body,
        input.memo === undefined ? str(row['memo']) : input.memo,
        opts.byUser === false ? (row['user_edited_at'] ?? null) : at,
        at,
        id,
      ]);
      await this.touchWork(tx, workId);
      return toReview((await tx.query('SELECT * FROM media_reviews WHERE id = $1', [id]))[0]!);
    });
  }

  async deleteChild(userId: string, table: 'media_reviews' | 'media_owned' | 'media_links', id: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const row = await this.childRow(tx, table, userId, id);
      if (!row) return false;
      await tx.query(`DELETE FROM ${table} WHERE id = $1 AND user_id = $2`, [id, userId]);
      await this.touchWork(tx, String(row['work_id']));
      return true;
    });
  }

  async addOwned(userId: string, workId: string, input: OwnedInput & { itemType: OwnedType }): Promise<OwnedItem | null> {
    return this.db.transaction(async (tx) => {
      if (!(await this.workRow(tx, userId, workId))) return null;
      await this.checkEntryOfWork(tx, userId, workId, input.entryId);
      const id = randomUUID();
      const at = nowIso();
      await tx.query(
        `INSERT INTO media_owned (id, user_id, work_id, entry_id, item_type, label, quantity, owned, store, memo, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
        [id, userId, workId, input.entryId ?? null, input.itemType, input.label ?? null, input.quantity ?? null, input.owned ?? true, input.store ?? null, input.memo ?? null, at],
      );
      await this.touchWork(tx, workId);
      return toOwned((await tx.query('SELECT * FROM media_owned WHERE id = $1', [id]))[0]!);
    });
  }

  async updateOwned(userId: string, id: string, input: OwnedInput): Promise<OwnedItem | null> {
    return this.db.transaction(async (tx) => {
      const row = await this.childRow(tx, 'media_owned', userId, id);
      if (!row) return null;
      const cur = toOwned(row);
      if (input.entryId !== undefined) await this.checkEntryOfWork(tx, userId, cur.workId, input.entryId);
      await tx.query(
        'UPDATE media_owned SET entry_id = $1, item_type = $2, label = $3, quantity = $4, owned = $5, store = $6, memo = $7, updated_at = $8 WHERE id = $9',
        [
          input.entryId === undefined ? cur.entryId : input.entryId,
          input.itemType ?? cur.itemType,
          input.label === undefined ? cur.label : input.label,
          input.quantity === undefined ? cur.quantity : input.quantity,
          input.owned ?? cur.owned,
          input.store === undefined ? cur.store : input.store,
          input.memo === undefined ? cur.memo : input.memo,
          nowIso(),
          id,
        ],
      );
      await this.touchWork(tx, cur.workId);
      return toOwned((await tx.query('SELECT * FROM media_owned WHERE id = $1', [id]))[0]!);
    });
  }

  async addLink(userId: string, workId: string, input: LinkInput & { linkType: LinkType; url: string }): Promise<MediaLink | null> {
    return this.db.transaction(async (tx) => {
      if (!(await this.workRow(tx, userId, workId))) return null;
      await this.checkEntryOfWork(tx, userId, workId, input.entryId);
      let sortOrder = input.sortOrder;
      if (sortOrder === undefined) {
        const m = await tx.query<{ m: unknown }>('SELECT MAX(sort_order) AS m FROM media_links WHERE work_id = $1', [workId]);
        sortOrder = (int(m[0]?.m) ?? -1) + 1;
      }
      const id = randomUUID();
      await tx.query(
        `INSERT INTO media_links (id, user_id, work_id, entry_id, link_type, label, version, url, sort_order, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, userId, workId, input.entryId ?? null, input.linkType, input.label ?? null, input.version ?? null, input.url, sortOrder, nowIso()],
      );
      await this.touchWork(tx, workId);
      return toLink((await tx.query('SELECT * FROM media_links WHERE id = $1', [id]))[0]!);
    });
  }

  async updateLink(userId: string, id: string, input: LinkInput): Promise<MediaLink | null> {
    return this.db.transaction(async (tx) => {
      const row = await this.childRow(tx, 'media_links', userId, id);
      if (!row) return null;
      const cur = toLink(row);
      if (input.entryId !== undefined) await this.checkEntryOfWork(tx, userId, cur.workId, input.entryId);
      await tx.query('UPDATE media_links SET entry_id = $1, link_type = $2, label = $3, version = $4, url = $5, sort_order = $6 WHERE id = $7', [
        input.entryId === undefined ? cur.entryId : input.entryId,
        input.linkType ?? cur.linkType,
        input.label === undefined ? cur.label : input.label,
        input.version === undefined ? cur.version : input.version,
        input.url ?? cur.url,
        input.sortOrder ?? cur.sortOrder,
        id,
      ]);
      await this.touchWork(tx, cur.workId);
      return toLink((await tx.query('SELECT * FROM media_links WHERE id = $1', [id]))[0]!);
    });
  }

  // ── 포스터 (Core 저장소 — 표에는 ref 만) ──────────────────────────

  async setPoster(userId: string, workId: string, data: Buffer, originalName: string): Promise<MediaWork | null> {
    const row = await this.workRow(this.db, userId, workId);
    if (!row) return null;
    const ref = await putImage(this.files, data, originalName);
    const old = str(row['poster_ref']);
    try {
      await this.db.query('UPDATE media_works SET poster_ref = $1, updated_at = $2 WHERE id = $3 AND user_id = $4', [ref, nowIso(), workId, userId]);
    } catch (err) {
      await removeImage(this.files, ref); // 표에 못 적었으면 방금 쓴 파일을 남기지 않음
      throw err;
    }
    await removeImage(this.files, old);
    const fresh = await this.workRow(this.db, userId, workId);
    return fresh ? toWork(fresh, []) : null;
  }

  async getPoster(userId: string, workId: string): Promise<{ data: Buffer; mime: string } | null> {
    const row = await this.workRow(this.db, userId, workId);
    const ref = row ? (str(row['poster_ref']) ?? str((await infoRow(this.db, userId, workId))?.['poster_ref'])) : null;
    return ref ? readImage(this.files, ref) : null;
  }

  /** 사용자가 올린 포스터만 지운다 (받은 포스터는 연결을 끊을 때) */
  async deletePoster(userId: string, workId: string): Promise<boolean> {
    const row = await this.workRow(this.db, userId, workId);
    if (!row) return false;
    const ref = str(row['poster_ref']);
    await this.db.query('UPDATE media_works SET poster_ref = NULL, updated_at = $1 WHERE id = $2 AND user_id = $3', [nowIso(), workId, userId]);
    await removeImage(this.files, ref);
    return true;
  }

  /** 저장소 이동·백업이 쓰는 포스터 목록 */
  async listPosterRefs(): Promise<string[]> {
    const rows = await this.db.query<{ poster_ref: string }>('SELECT DISTINCT poster_ref FROM media_works WHERE poster_ref IS NOT NULL');
    return rows.map((r) => String(r.poster_ref));
  }

  /** 다른 모듈·가져오기용 가벼운 검색 (ServiceRegistry 'media.library') */
  async findWorks(userId: string, q: string): Promise<Array<{ id: string; kind: WorkKind; titles: string[] }>> {
    const list = await this.listWorks(userId, { q });
    return list.map((w) => ({ id: w.id, kind: w.kind, titles: [w.titleKo, w.titleJa, w.titleEn, ...w.aliases].filter((t): t is string => Boolean(t)) }));
  }
}

function stripSummary(s: ProgressState & { summary?: string }): ProgressState {
  return { entryStatus: s.entryStatus, run: s.run };
}
