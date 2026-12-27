import { createHash, randomUUID } from 'node:crypto';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { MediaBook, MediaWorkDetail } from '../../types/index.js';
import type {
  ImportApplyResult,
  ImportBookCounts,
  ImportBookTarget,
  ImportChange,
  ImportCounts,
  ImportHistory,
  ImportHistoryItem,
  ImportItemResult,
  ImportMatch,
  ImportNote,
  ImportPreview,
  ImportPreviewBook,
  ImportPreviewItem,
  ImportUnsupported,
} from '../../types/import.js';
import { readBooks } from '../book-rows.js';
import { BookService } from '../books.js';
import { normalizeSearch } from '../search.js';
import { MediaError, MediaService } from '../service.js';
import { bookLinkKeys, type ParsedBookRecord } from './books.js';
import { sameEntry } from './interpret.js';
import { NotionExportError, readNotionExport } from './notion-files.js';
import { displayTitle, readRecords, titleKeys, type ParsedRecord } from './records.js';
import { ZipError } from './zip.js';

// ── 노션 가져오기: 미리보기 → 고른 것만 저장 ─────────────────────────────
//
// 미리보기는 DB 를 바꾸지 않는다. 읽은 기록은 메모리에 잠깐만 두고(30분, 원본 ZIP 은 두지 않음),
// 저장할 때 그 사이 바뀐 것이 있을 수 있으므로 DB 와 다시 견준다.
//
// 분류:
// - 이미 가져옴(unchanged): 같은 source_ref 의 작품이 있고 원문 지문도 같음 → 저장 대상이 아님
// - 충돌(conflict):         같은 source_ref 의 작품이 있는데 노션 쪽이 바뀜 → 고르면 아래 규칙으로
// - 중복 후보(duplicate):   제목(별칭 포함)이나 후기 글이 같은 다른 작품이 있음 → 합치지 않고 물어봄
// - 신규(new)
// 충돌 규칙: 사용자가 고친 후기는 덮어쓰지 않는다 · 앱에서 지운 항목·후기는 다시 만들지 않는다 ·
//           있는 항목의 시청 상태는 앱의 기록이 우선(바꾸지 않음) · 새 항목·후기는 넣는다.
//
// 도서는 작품과 따로 고르고 따로 센다(전에 작품만 가져왔어도 도서를 더할 수 있게). 붙일 애니는 미리보기에서 짐작해
// 보여 주고 저장할 때 고른 대로 붙인다. 애니를 아직 안 가져왔으면 link_ref 에 적어 두었다가 가져올 때 붙인다.
// 앱에서 고친 도서(user_edited_at)는 덮어쓰지 않는다.

const TTL_MS = 30 * 60 * 1000;
const MAX_PER_USER = 2;
const MAX_TOTAL = 20;
const HISTORY_LIMIT = 50;
/** 이보다 짧은 후기는 우연히 같을 수 있어 중복을 찾는 데 쓰지 않는다 */
const SAME_REVIEW_MIN = 20;

interface Pending {
  id: string;
  userId: string;
  fileName: string;
  fileHash: string;
  expiresAt: number;
  records: ParsedRecord[];
  books: ParsedBookRecord[];
  unsupported: ImportUnsupported[];
}

interface WorkInfo {
  id: string;
  title: string;
  keys: Set<string>;
}

/** DB 에서 읽은, 견주는 데 필요한 것 */
interface Known {
  works: WorkInfo[];
  workByRef: Map<string, string>;
  /** source_ref → 마지막으로 가져온 지문 */
  hashByRef: Map<string, string>;
  /** source_ref → 지금까지 본 항목·후기 ref */
  seenByRef: Map<string, Set<string>>;
  /** 후기 글 → 작품 ID */
  workByReview: Map<string, string>;
  books: MediaBook[];
}

type Row = Record<string, unknown>;

const text = (v: unknown): string | null => (v == null ? null : String(v));
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v ?? ''));
const sha = (v: string | Buffer): string => createHash('sha256').update(v).digest('hex');
const excerpt = (s: string | null): string | null => (s && s.length > 2000 ? `${s.slice(0, 2000)}…` : s);

function stringList(v: unknown): string[] {
  try {
    const list: unknown = JSON.parse(String(v ?? '[]'));
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const entryRef = (r: ParsedRecord, key: string): string => `${r.sourceRef}/e:${key}`;
const reviewRef = (r: ParsedRecord, key: string): string => `${r.sourceRef}/r:${key}`;
/** 항목·후기가 아닌 부분(제목·메모·태그·소장·링크)의 지문 — 여기만 바뀐 것도 알려 주려고 */
const otherRef = (r: ParsedRecord): string =>
  `other:${sha(JSON.stringify([r.titleKo, r.titleJa, r.titleEn, r.aliases, r.tags, r.categories, r.memo, r.owned, r.links]))}`;

function childRefs(r: ParsedRecord): string[] {
  return [...r.entries.map((e) => entryRef(r, e.key)), ...r.reviews.map((v) => reviewRef(r, v.key)), otherRef(r)];
}

const entryLabel = (e: { label: string | null; title: string | null }): string => [e.label, e.title].filter(Boolean).join(' · ');

/** 충돌한 기록에서 할 일. 미리보기와 저장이 같은 함수를 쓴다 */
interface Plan {
  changes: ImportChange[];
  addEntries: string[];
  addReviews: string[];
  updateReviews: { id: string; body: string }[];
  reviewsKept: number;
}

function planConflict(r: ParsedRecord, work: MediaWorkDetail, seen: Set<string>): Plan {
  const plan: Plan = { changes: [], addEntries: [], addReviews: [], updateReviews: [], reviewsKept: 0 };
  for (const v of r.reviews) {
    const ref = reviewRef(r, v.key);
    const mine = work.reviews.find((x) => x.sourceRef === ref);
    if (!mine) {
      const deleted = seen.has(ref);
      if (!deleted) plan.addReviews.push(v.key);
      plan.changes.push({ field: 'review', label: null, current: null, incoming: excerpt(v.body), action: deleted ? 'keep' : 'add', reason: deleted ? 'deleted' : null });
    } else if ((mine.body ?? '') !== v.body) {
      const edited = mine.userEditedAt !== null;
      if (edited) plan.reviewsKept++;
      else plan.updateReviews.push({ id: mine.id, body: v.body });
      plan.changes.push({
        field: 'review',
        label: null,
        current: excerpt(mine.body),
        incoming: excerpt(v.body),
        action: edited ? 'keep' : 'update',
        reason: edited ? 'edited' : null,
      });
    }
  }
  for (const e of r.entries) {
    const ref = entryRef(r, e.key);
    const like = { entryType: e.entryType, seqNumber: e.seqNumber, label: e.label ?? '', title: e.title, date: null };
    const mine =
      work.entries.find((x) => x.sourceRef === ref) ??
      work.entries.find((x) => sameEntry(like, { entryType: x.entryType, seqNumber: x.seqNumber, label: x.label ?? '', title: x.title, date: null }));
    if (mine) {
      if (mine.status !== e.status && !e.uncertain) {
        plan.changes.push({ field: 'entry_status', label: entryLabel(mine), current: mine.status, incoming: e.status, action: 'keep', reason: 'app_record' });
      }
      continue;
    }
    const deleted = seen.has(ref);
    if (!deleted) plan.addEntries.push(e.key);
    plan.changes.push({ field: 'entry', label: entryLabel(e), current: null, incoming: e.status, action: deleted ? 'keep' : 'add', reason: deleted ? 'deleted' : null });
  }
  if (!seen.has(otherRef(r))) plan.changes.push({ field: 'other', label: null, current: null, incoming: null, action: 'keep', reason: 'app_record' });
  return plan;
}

export class ImportService {
  private readonly pending = new Map<string, Pending>();
  /** 사용자마다 저장은 하나씩 (두 번 눌러도 두 번 들어가지 않게) */
  private readonly queue = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: DbProvider,
    private readonly now: () => number = Date.now,
  ) {}

  async preview(userId: string, zip: Buffer, fileName: string): Promise<ImportPreview> {
    let parsed;
    try {
      parsed = readRecords(readNotionExport(zip));
    } catch (err) {
      if (err instanceof ZipError || err instanceof NotionExportError) throw new MediaError(400, err.code, err.message);
      throw err;
    }
    this.sweep();
    const mine = [...this.pending.values()].filter((p) => p.userId === userId);
    for (const p of mine.slice(0, Math.max(0, mine.length - MAX_PER_USER + 1))) this.pending.delete(p.id);
    while (this.pending.size >= MAX_TOTAL) this.pending.delete(this.pending.keys().next().value!);
    const p: Pending = { id: randomUUID(), userId, fileName, fileHash: sha(zip), expiresAt: this.now() + TTL_MS, ...parsed };
    this.pending.set(p.id, p);

    const known = await this.known(this.db, userId);
    const items: ImportPreviewItem[] = [];
    for (const [i, r] of p.records.entries()) items.push(await this.previewItem(userId, r, String(i), p.records.slice(0, i), known));
    const books = p.books.map((b, i) => previewBook(b, `b${i}`, p, known));
    return {
      importId: p.id,
      fileName,
      expiresAt: new Date(p.expiresAt).toISOString(),
      counts: countItems(items, p.unsupported),
      items,
      bookCounts: countBooks(books),
      books,
      unsupported: p.unsupported,
    };
  }

  /** bookTargets: 도서 key → 붙일 곳 (없으면 짐작한 연결) */
  async apply(userId: string, importId: string, keys: string[], bookTargets: Record<string, ImportBookTarget> = {}): Promise<ImportApplyResult> {
    const before = this.queue.get(userId) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(() => this.applyNow(userId, importId, keys, bookTargets));
    this.queue.set(userId, run);
    try {
      return await run;
    } finally {
      if (this.queue.get(userId) === run) this.queue.delete(userId);
    }
  }

  async history(userId: string): Promise<ImportHistory[]> {
    const rows = await this.db.query<Row>(`SELECT * FROM media_imports WHERE user_id = $1 ORDER BY created_at DESC, id LIMIT ${HISTORY_LIMIT}`, [userId]);
    return rows.map((r) => ({
      id: String(r['id']),
      source: String(r['source']),
      fileName: text(r['file_name']),
      created: Number(r['created_count']),
      updated: Number(r['updated_count']),
      kept: Number(r['kept_count']),
      skipped: Number(r['skipped_count']),
      createdAt: iso(r['created_at']),
    }));
  }

  async historyItems(userId: string, historyId: string): Promise<ImportHistoryItem[] | null> {
    const own = await this.db.query('SELECT id FROM media_imports WHERE id = $1 AND user_id = $2', [historyId, userId]);
    if (own.length === 0) return null;
    // 지운 작품은 링크가 되지 않게 work_id 를 비운다
    const rows = await this.db.query<Row>(
      `SELECT i.source_ref, i.title, i.result, i.raw, i.book_id, w.id AS live_work_id, b.id AS live_book_id, b.work_id AS book_work_id
         FROM media_import_items i
         LEFT JOIN media_works w ON w.id = i.work_id AND w.user_id = i.user_id
         LEFT JOIN media_books b ON b.id = i.book_id AND b.user_id = i.user_id
        WHERE i.import_id = $1 AND i.user_id = $2 ORDER BY i.created_at, i.title`,
      [historyId, userId],
    );
    return rows.map((r) => ({
      sourceRef: String(r['source_ref']),
      title: String(r['title']),
      result: String(r['result']) as ImportItemResult,
      workId: text(r['book_id'] == null ? r['live_work_id'] : r['book_work_id']),
      isBook: r['book_id'] != null,
      deleted: (r['book_id'] == null ? r['live_work_id'] : r['live_book_id']) == null,
      raw: text(r['raw']),
    }));
  }

  // ── 안쪽 ────────────────────────────────────────────────────────

  private sweep(): void {
    for (const [id, p] of this.pending) if (p.expiresAt <= this.now()) this.pending.delete(id);
  }

  private async known(db: DbProvider, userId: string): Promise<Known> {
    const known: Known = { works: [], workByRef: new Map(), hashByRef: new Map(), seenByRef: new Map(), workByReview: new Map(), books: await readBooks(db, userId) };
    for (const w of await db.query<Row>('SELECT id, title_ko, title_ja, title_en, aliases, source_ref FROM media_works WHERE user_id = $1 ORDER BY created_at, id', [userId])) {
      const titles = { titleKo: text(w['title_ko']), titleJa: text(w['title_ja']), titleEn: text(w['title_en']), aliases: stringList(w['aliases']) };
      known.works.push({ id: String(w['id']), title: displayTitle(titles), keys: titleKeys(titles) });
      if (w['source_ref'] != null) known.workByRef.set(String(w['source_ref']), String(w['id']));
    }
    for (const i of await db.query<Row>('SELECT source_ref, content_hash, child_refs FROM media_import_items WHERE user_id = $1 ORDER BY created_at, id', [userId])) {
      const ref = String(i['source_ref']);
      known.hashByRef.set(ref, String(i['content_hash']));
      // 항목·후기는 쌓고, 'other:' 지문은 마지막 것만
      const seen = new Set([...(known.seenByRef.get(ref) ?? [])].filter((x) => !x.startsWith('other:')));
      for (const c of stringList(i['child_refs'])) seen.add(c);
      known.seenByRef.set(ref, seen);
    }
    for (const v of await db.query<Row>('SELECT work_id, body FROM media_reviews WHERE user_id = $1 AND body IS NOT NULL', [userId])) {
      const key = normalizeSearch(String(v['body']));
      if (key.length >= SAME_REVIEW_MIN) known.workByReview.set(key, String(v['work_id']));
    }
    return known;
  }

  private async previewItem(userId: string, r: ParsedRecord, key: string, earlier: ParsedRecord[], known: Known): Promise<ImportPreviewItem> {
    const { hash, ...record } = r;
    const base = { ...record, key, matches: [] as ImportMatch[], changes: [] as ImportChange[], importedBefore: false, selected: false };
    const workId = known.workByRef.get(r.sourceRef);
    if (workId) {
      const title = known.works.find((w) => w.id === workId)?.title ?? displayTitle(r);
      const matches = [{ workId, title, section: null }];
      if (known.hashByRef.get(r.sourceRef) === hash) return { ...base, classification: 'unchanged', matches };
      const work = await new MediaService(this.db, null).getWork(userId, workId);
      const changes = work ? planConflict(r, work, known.seenByRef.get(r.sourceRef) ?? new Set()).changes : [];
      return { ...base, classification: 'conflict', matches, changes };
    }
    const matches = findMatches(r, earlier, known);
    const importedBefore = known.hashByRef.has(r.sourceRef);
    const classification = matches.length > 0 ? 'duplicate' : 'new';
    return { ...base, classification, matches, importedBefore, selected: classification === 'new' && !importedBefore };
  }

  private async applyNow(userId: string, importId: string, keys: string[], bookTargets: Record<string, ImportBookTarget>): Promise<ImportApplyResult> {
    this.sweep();
    const p = this.pending.get(importId);
    if (!p || p.userId !== userId) throw new MediaError(410, 'IMPORT_EXPIRED', '미리보기가 만료됐습니다. 파일을 다시 올려 주세요.');
    const chosen = new Set(keys);
    const out: ImportApplyResult = { historyId: null, created: 0, updated: 0, kept: 0, skipped: 0, reviewsKept: 0, books: { created: 0, updated: 0, kept: 0, skipped: 0, waiting: 0 }, items: [] };

    // 하나라도 실패하면 모두 되돌린다 (반만 들어간 상태를 남기지 않음)
    await this.db.transaction(async (tx) => {
      const media = new MediaService(tx, null);
      const books = new BookService(tx);
      const known = await this.known(tx, userId);
      const categories = new Map((await media.listCategories(userId)).map((c) => [c.name.toLowerCase(), c.id]));
      const historyId = randomUUID();
      const started = this.now();
      await tx.query('INSERT INTO media_imports (id, user_id, source, file_name, file_hash, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [
        historyId,
        userId,
        'notion',
        p.fileName,
        p.fileHash,
        new Date(started).toISOString(),
      ]);
      for (const [i, r] of p.records.entries()) {
        const key = String(i);
        const title = displayTitle(r);
        const existing = known.workByRef.get(r.sourceRef) ?? null;
        if (!chosen.has(key) || (existing && known.hashByRef.get(r.sourceRef) === r.hash)) {
          out.skipped++;
          if (chosen.has(key)) out.items.push({ key, title, result: 'skipped', workId: existing });
          continue;
        }
        let result: ImportItemResult;
        let workId: string;
        if (existing) {
          workId = existing;
          const work = (await media.getWork(userId, workId))!;
          const plan = planConflict(r, work, known.seenByRef.get(r.sourceRef) ?? new Set());
          for (const k of plan.addEntries) await media.addEntry(userId, workId, entryInput(r, k));
          for (const k of plan.addReviews) await addReview(media, userId, workId, r, k);
          for (const u of plan.updateReviews) await media.updateReview(userId, u.id, { body: u.body }, { byUser: false });
          out.reviewsKept += plan.reviewsKept;
          result = plan.addEntries.length + plan.addReviews.length + plan.updateReviews.length > 0 ? 'updated' : 'kept';
        } else {
          workId = await createWork(media, userId, r, categories);
          known.workByRef.set(r.sourceRef, workId);
          await books.attachWaiting(userId, r.sourceRef, workId);
          result = 'created';
        }
        out[result]++;
        out.items.push({ key, title, result, workId });
        await tx.query(
          `INSERT INTO media_import_items (id, user_id, import_id, source_ref, content_hash, title, result, work_id, child_refs, raw, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          // 1ms 씩 늘려 파일 순서를 남긴다
          [randomUUID(), userId, historyId, r.sourceRef, r.hash, title, result, workId, JSON.stringify(childRefs(r)), r.raw, new Date(started + i).toISOString()],
        );
      }
      for (const [i, b] of p.books.entries()) {
        const key = `b${i}`;
        const mine = known.books.find((x) => x.sourceRef === b.sourceRef) ?? null;
        if (!chosen.has(key) || (mine && known.hashByRef.get(b.sourceRef) === b.hash)) {
          out.books.skipped++;
          if (chosen.has(key)) out.items.push({ key, title: b.title, result: 'skipped', workId: mine?.workId ?? null });
          continue;
        }
        const { totalVolumes, ownership, ownedVolumes, ownedPaper, ownedEbook, title, bookType, isOriginal, memo } = b;
        const input = { totalVolumes, ownership, ownedVolumes, ownedPaper, ownedEbook, title, bookType, isOriginal, memo };
        let result: 'created' | 'updated' | 'kept';
        let saved: MediaBook;
        if (mine) {
          // 붙은 곳은 앱에서 정한 대로 둔다
          const keep = mine.userEditedAt !== null;
          saved = keep ? mine : (await books.update(userId, mine.id, input, { byUser: false }))!;
          result = keep ? 'kept' : 'updated';
        } else {
          const to = resolveTarget(bookTargets[key] ?? targetOf(b, p, known), b, p, known);
          saved = await books.create(userId, { ...input, workId: to.workId }, { byUser: false, sourceRef: b.sourceRef, linkRef: to.workId ? null : to.linkRef });
          if (!to.workId && to.linkRef) out.books.waiting++;
          result = 'created';
        }
        out.books[result]++;
        out.items.push({ key, title, result, workId: saved.workId });
        await tx.query(
          `INSERT INTO media_import_items (id, user_id, import_id, source_ref, content_hash, title, result, book_id, raw, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [randomUUID(), userId, historyId, b.sourceRef, b.hash, title, result, saved.id, b.raw, new Date(started + p.records.length + i).toISOString()],
        );
      }
      const total = { created: out.created + out.books.created, updated: out.updated + out.books.updated, kept: out.kept + out.books.kept };
      if (total.created + total.updated + total.kept === 0) {
        // 넣은 것이 없으면 이력도 남기지 않는다
        await tx.query('DELETE FROM media_imports WHERE id = $1', [historyId]);
        return;
      }
      out.historyId = historyId;
      await tx.query('UPDATE media_imports SET created_count = $1, updated_count = $2, kept_count = $3, skipped_count = $4 WHERE id = $5', [
        total.created,
        total.updated,
        total.kept,
        out.skipped + out.books.skipped,
        historyId,
      ]);
    });
    return out;
  }
}

/** 제목이나 후기가 같은 것 — 앱의 작품과 같은 파일의 앞 기록에서. 시즌·극장판이 다를 수 있어 합치지 않는다 */
function findMatches(r: ParsedRecord, earlier: ParsedRecord[], known: Known): ImportMatch[] {
  const keys = titleKeys(r);
  const shares = (other: Set<string>) => [...keys].some((k) => other.has(k));
  const byReview = new Set(r.reviews.map((v) => known.workByReview.get(normalizeSearch(v.body))));
  return [
    ...known.works.filter((w) => shares(w.keys) || byReview.has(w.id)).map((w) => ({ workId: w.id, title: w.title, section: null })),
    ...earlier.filter((e) => shares(titleKeys(e))).map((e) => ({ workId: null, title: displayTitle(e), section: e.section })),
  ];
}

// ── 도서 ─────────────────────────────────────────────────────────────

/** 같은 자리(애니 하나의 표, 도서 DB 하나)에서 온 것인지 볼 때 쓰는 앞부분 */
const placeOf = (ref: string): string => ref.replace(/[/#]b:.*$/, '');

/** 처음에 골라 둘 연결: 앱에 있는 애니 > 이 파일의 애니 > 이름이 같은 앱의 작품 > 따로 */
function targetOf(b: ParsedBookRecord, p: Pick<Pending, 'records'>, known: Known): ImportBookTarget {
  if (b.link?.sourceRef) {
    const workId = known.workByRef.get(b.link.sourceRef);
    if (workId) return `work:${workId}`;
    const i = p.records.findIndex((r) => r.sourceRef === b.link!.sourceRef);
    if (i >= 0) return `record:${i}`;
  }
  const work = sameNameWork(b, known);
  return work ? `work:${work.id}` : 'none';
}

function sameNameWork(b: ParsedBookRecord, known: Known): WorkInfo | null {
  const keys = bookLinkKeys(b);
  return known.works.find((w) => [...w.keys].some((k) => keys.has(k))) ?? null;
}

function resolveTarget(target: ImportBookTarget, b: ParsedBookRecord, p: Pick<Pending, 'records'>, known: Known): { workId: string | null; linkRef: string | null } {
  if (target === 'none') return { workId: null, linkRef: null };
  const id = /^work:(.+)$/.exec(target)?.[1];
  if (id) {
    // 방금 이 가져오기로 만든 작품은 workByRef 에만 있다
    if (!known.works.some((w) => w.id === id) && ![...known.workByRef.values()].includes(id)) throw new MediaError(400, 'UNKNOWN_WORK', `도서를 붙일 작품이 없습니다: ${b.title}`);
    return { workId: id, linkRef: null };
  }
  const record = p.records[Number(/^record:(\d+)$/.exec(target)?.[1] ?? NaN)];
  if (!record) throw new MediaError(400, 'UNKNOWN_WORK', `도서를 붙일 작품이 없습니다: ${b.title}`);
  return { workId: known.workByRef.get(record.sourceRef) ?? null, linkRef: record.sourceRef };
}

function previewBook(b: ParsedBookRecord, key: string, p: Pick<Pending, 'records' | 'books'>, known: Known): ImportPreviewBook {
  const { hash, ...record } = b;
  const mine = known.books.find((x) => x.sourceRef === b.sourceRef) ?? null;
  const target = mine ? (mine.workId ? `work:${mine.workId}` : 'none') : targetOf(b, p, known);
  const base = { ...record, key, matches: [] as ImportMatch[], keepsApp: false, importedBefore: false, selected: false, target };
  if (mine) {
    const matches = [{ workId: mine.workId, title: mine.title, section: null }];
    if (known.hashByRef.get(b.sourceRef) === hash) return { ...base, classification: 'unchanged', matches };
    return { ...base, classification: 'conflict', matches, keepsApp: mine.userEditedAt !== null };
  }
  const notes: ImportNote[] = [...b.notes];
  let link = b.link;
  if (!link && target.startsWith('work:')) {
    const work = known.works.find((w) => `work:${w.id}` === target)!;
    link = { sourceRef: null, title: work.title, reason: 'title' };
    notes.push({ level: 'unresolved', code: 'link_guess', text: work.title });
  }
  const matches = findBookMatches(b, target, p, known);
  const importedBefore = known.hashByRef.has(b.sourceRef);
  const classification = matches.length > 0 ? 'duplicate' : 'new';
  return { ...base, link, notes, classification, matches, importedBefore, selected: classification === 'new' && !importedBefore };
}

/**
 * 같은 도서일 수 있는 것 (합치지 않고 물어봄): 같은 애니에 붙고 종류가 같거나 모르며, 제목이 같거나 한쪽이 애니 이름만 적은 것.
 * 같은 도서 DB·같은 표에서 온 것끼리는 제목까지 같을 때만 — '본편'과 '앤솔로지'는 다른 도서다.
 */
function findBookMatches(b: ParsedBookRecord, target: ImportBookTarget, p: Pick<Pending, 'records' | 'books'>, known: Known): ImportMatch[] {
  const key = (s: string) => normalizeSearch(s.replace(/\s*(시리즈|series)$/i, ''));
  const mine = key(b.title);
  const same = (o: { title: string; bookType: string | null; sourceRef: string | null }, sameWork: boolean): boolean => {
    if (o.bookType !== null && b.bookType !== null && o.bookType !== b.bookType) return false;
    if (key(o.title) === mine) return true;
    if (!sameWork || (o.sourceRef && placeOf(o.sourceRef) === placeOf(b.sourceRef))) return false;
    const work = key(b.link?.title ?? '');
    return work !== '' && (work === mine || work === key(o.title));
  };
  const earlier = p.books.slice(0, p.books.indexOf(b));
  return [
    ...known.books.filter((o) => same(o, o.workId !== null && target === `work:${o.workId}`)).map((o) => ({ workId: o.workId, title: o.title, section: null })),
    ...earlier.filter((o) => same(o, target !== 'none' && targetOf(o, p, known) === target)).map((o) => ({ workId: null, title: o.title, section: o.section })),
  ];
}

function countBooks(books: ImportPreviewBook[]): ImportBookCounts {
  const of = (c: ImportPreviewBook['classification']) => books.filter((b) => b.classification === c).length;
  return {
    total: books.length,
    new: of('new'),
    duplicate: of('duplicate'),
    conflict: of('conflict'),
    unchanged: of('unchanged'),
    unresolved: books.filter((b) => b.notes.some((n) => n.level === 'unresolved')).length,
  };
}

function countItems(items: ImportPreviewItem[], unsupported: ImportUnsupported[]): ImportCounts {
  const of = (c: ImportPreviewItem['classification']) => items.filter((i) => i.classification === c).length;
  const open = items.map((i) => i.notes.filter((n) => n.level === 'unresolved').length);
  return {
    total: items.length,
    new: of('new'),
    duplicate: of('duplicate'),
    conflict: of('conflict'),
    unchanged: of('unchanged'),
    unresolved: open.filter((n) => n > 0).length,
    unresolvedNotes: open.reduce((a, b) => a + b, 0),
    unsupported: unsupported.reduce((a, u) => a + u.count, 0),
  };
}

function entryInput(r: ParsedRecord, key: string) {
  const e = r.entries.find((x) => x.key === key)!;
  return {
    entryType: e.entryType,
    seqNumber: e.seqNumber,
    label: e.label,
    title: e.title,
    totalEpisodes: e.totalEpisodes,
    status: e.status,
    memo: e.memo,
    runs: e.runs,
    sourceRef: entryRef(r, key),
  };
}

async function addReview(media: MediaService, userId: string, workId: string, r: ParsedRecord, key: string): Promise<void> {
  const v = r.reviews.find((x) => x.key === key)!;
  await media.addReview(userId, workId, { body: v.body, sourceRef: reviewRef(r, key) }, { byUser: false });
}

async function createWork(media: MediaService, userId: string, r: ParsedRecord, categories: Map<string, string>): Promise<string> {
  const categoryIds: string[] = [];
  for (const name of r.categories) {
    const id = categories.get(name.toLowerCase()) ?? (await media.createCategory(userId, { name })).id;
    categories.set(name.toLowerCase(), id);
    categoryIds.push(id);
  }
  const work = await media.createWork(userId, {
    kind: r.kind,
    titleKo: r.titleKo,
    titleJa: r.titleJa,
    titleEn: r.titleEn,
    aliases: r.aliases,
    tags: r.tags,
    memo: r.memo,
    categoryIds,
    sourceRef: r.sourceRef,
    entries: r.entries.map((e) => entryInput(r, e.key)),
  });
  for (const v of r.reviews) await addReview(media, userId, work.id, r, v.key);
  for (const o of r.owned) {
    const entryId = o.entryKey ? (work.entries.find((e) => e.sourceRef === entryRef(r, o.entryKey!))?.id ?? null) : null;
    await media.addOwned(userId, work.id, { entryId, itemType: o.itemType, label: o.label, quantity: o.quantity, owned: o.owned, store: o.store, memo: o.memo });
  }
  for (const l of r.links) await media.addLink(userId, work.id, l);
  return work.id;
}
