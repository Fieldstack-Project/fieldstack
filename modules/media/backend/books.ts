import { randomUUID } from 'node:crypto';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { BookOwnership, BookSort, BookType, MediaBook } from '../types/index.js';
import { readBooks } from './book-rows.js';
import { putImage, readImage, removeImage, type FileStore } from './file-store.js';
import { buildSearchKey, normalizeSearch } from './search.js';
import { MediaError, nowIso } from './service.js';
import { sortBooks } from './sort.js';

// ── 도서: 애니의 원작·관련 도서와 보유 권수 ──────────────────────────────
//
// 작품에 붙이거나(workId) 애니 없이 따로 둔다(null). 보유 상태와 권수는 늘 서로 맞게 저장한다:
// - 가진 권수가 1 이상이면 owned, 0 이면 owned 가 아님
// - owned 가 아니면 가진 권수는 0, 종이·전자 권수는 비움
// - owned 인데 가진 권수가 null 이면 "보유, 권수 미상"

export interface BookInput {
  workId?: string | null;
  title?: string;
  bookType?: BookType | null;
  isOriginal?: boolean;
  totalVolumes?: number | null;
  ownership?: BookOwnership;
  ownedVolumes?: number | null;
  ownedPaper?: number | null;
  ownedEbook?: number | null;
  originalTitle?: string | null;
  author?: string | null;
  artist?: string | null;
  originId?: string | null;
  memo?: string | null;
}

/** 가져오기만 쓰는 값 */
export interface BookOrigin {
  byUser?: boolean;
  sourceRef?: string | null;
  linkRef?: string | null;
}

export interface BookCounts {
  totalVolumes: number | null;
  ownership: BookOwnership;
  ownedVolumes: number | null;
  ownedPaper: number | null;
  ownedEbook: number | null;
}

const bad = (message: string) => new MediaError(400, 'INVALID_INPUT', message);

/** 보유 상태와 권수를 서로 맞춘다 (맞출 수 없으면 400) */
export function settleCounts(c: BookCounts): BookCounts {
  const parts = Math.max(c.ownedPaper ?? 0, c.ownedEbook ?? 0);
  const owned = c.ownedVolumes ?? (parts > 0 ? parts : null);
  if (owned !== null && owned < parts) throw bad('보유 권수가 종이책·전자책 권수보다 적습니다.');
  if (c.ownership !== 'owned' && (owned ?? 0) > 0) throw bad('보유 권수가 있으면 "보유"여야 합니다.');
  if (owned !== null && c.totalVolumes !== null && owned > c.totalVolumes) throw bad('보유 권수가 총 권수보다 많습니다.');
  if (c.ownership !== 'owned' || owned === 0) {
    return { totalVolumes: c.totalVolumes, ownership: c.ownership === 'planned' ? 'planned' : 'none', ownedVolumes: 0, ownedPaper: null, ownedEbook: null };
  }
  return { ...c, ownedVolumes: owned };
}

/** 제목·원제·작가 어느 것으로도 찾게 */
const searchKey = (b: BookInput): string => buildSearchKey([b.title, b.originalTitle, b.author, b.artist]);

export class BookService {
  /** files: 표지를 두는 곳 — 표지를 다루지 않는 가져오기에서는 없음 */
  constructor(
    private readonly db: DbProvider,
    private readonly files: FileStore | null = null,
  ) {}

  async list(userId: string, q?: string, sort: BookSort = 'title'): Promise<MediaBook[]> {
    const search = normalizeSearch(q);
    if (q && q.trim() !== '' && search === '') return []; // 기호만 적은 검색어
    return sortBooks(await readBooks(this.db, userId, search ? { search } : {}), sort);
  }

  async get(userId: string, id: string): Promise<MediaBook | null> {
    return (await readBooks(this.db, userId, { id }))[0] ?? null;
  }

  private async checkWork(db: DbProvider, userId: string, workId: string | null): Promise<void> {
    if (!workId) return;
    const rows = await db.query('SELECT id FROM media_works WHERE id = $1 AND user_id = $2', [workId, userId]);
    if (rows.length === 0) throw new MediaError(400, 'UNKNOWN_WORK', '없는 작품입니다.');
  }

  async create(userId: string, input: BookInput & { title: string }, origin: BookOrigin = {}): Promise<MediaBook> {
    const counted = (input.ownedVolumes ?? 0) > 0 || (input.ownedPaper ?? 0) > 0 || (input.ownedEbook ?? 0) > 0;
    const c = settleCounts({
      totalVolumes: input.totalVolumes ?? null,
      ownership: input.ownership ?? (counted ? 'owned' : 'none'),
      ownedVolumes: input.ownedVolumes ?? null,
      ownedPaper: input.ownedPaper ?? null,
      ownedEbook: input.ownedEbook ?? null,
    });
    const id = randomUUID();
    await this.db.transaction(async (tx) => {
      await this.checkWork(tx, userId, input.workId ?? null);
      const at = nowIso();
      await tx.query(
        `INSERT INTO media_books (id, user_id, work_id, title, search_key, book_type, is_original, total_volumes, ownership, owned_volumes,
                                  owned_paper, owned_ebook, memo, source_ref, link_ref, user_edited_at, created_at, updated_at, original_title, author, artist, origin_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $17, $18, $19, $20, $21)`,
        [
          id, userId, input.workId ?? null, input.title, searchKey(input), input.bookType ?? null, input.isOriginal ?? true,
          c.totalVolumes, c.ownership, c.ownedVolumes, c.ownedPaper, c.ownedEbook, input.memo ?? null,
          origin.sourceRef ?? null, origin.linkRef ?? null, origin.byUser === false ? null : at, at,
          input.originalTitle ?? null, input.author ?? null, input.artist ?? null, input.originId ?? null,
        ],
      );
    });
    return (await this.get(userId, id))!;
  }

  async update(userId: string, id: string, input: BookInput, origin: Pick<BookOrigin, 'byUser'> = {}): Promise<MediaBook | null> {
    const ok = await this.db.transaction(async (tx) => {
      const cur = (await readBooks(tx, userId, { id }))[0];
      if (!cur) return false;
      const next = { ...cur, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as MediaBook;
      // 권수만 고치면 보유 상태가 따라가고, 상태만 "없음·예정"으로 바꾸면 권수를 비운다
      const touchesCounts = input.ownedVolumes !== undefined || input.ownedPaper !== undefined || input.ownedEbook !== undefined;
      if (input.ownership === undefined && touchesCounts) {
        if (input.ownedVolumes === undefined) next.ownedVolumes = null; // 종이·전자 권수에서 다시 셈
        if (Math.max(next.ownedVolumes ?? 0, next.ownedPaper ?? 0, next.ownedEbook ?? 0) > 0) next.ownership = 'owned';
      } else if (input.ownership !== undefined && !touchesCounts) {
        if (input.ownership !== 'owned') [next.ownedVolumes, next.ownedPaper, next.ownedEbook] = [null, null, null];
        else if (cur.ownership !== 'owned') next.ownedVolumes = null;
      }
      const c = settleCounts(next);
      if (input.workId !== undefined) await this.checkWork(tx, userId, input.workId);
      const at = nowIso();
      await tx.query(
        `UPDATE media_books SET work_id = $1, title = $2, search_key = $3, book_type = $4, is_original = $5, total_volumes = $6, ownership = $7,
                                owned_volumes = $8, owned_paper = $9, owned_ebook = $10, memo = $11, user_edited_at = $12, updated_at = $13,
                                original_title = $14, author = $15, artist = $16, origin_id = $17
         WHERE id = $18 AND user_id = $19`,
        [
          next.workId, next.title, searchKey(next), next.bookType, next.isOriginal, c.totalVolumes, c.ownership,
          c.ownedVolumes, c.ownedPaper, c.ownedEbook, next.memo, origin.byUser === false ? cur.userEditedAt : at, at,
          next.originalTitle, next.author, next.artist, next.originId, id, userId,
        ],
      );
      // 연결을 직접 정했으면 가져오기의 짐작은 더 쓰지 않는다
      if (input.workId !== undefined && origin.byUser !== false) await tx.query('UPDATE media_books SET link_ref = NULL WHERE id = $1', [id]);
      return true;
    });
    return ok ? this.get(userId, id) : null;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const cover = await this.db.transaction(async (tx) => {
      const ref = await this.coverRef(tx, userId, id);
      if (ref !== undefined) await tx.query('DELETE FROM media_books WHERE id = $1 AND user_id = $2', [id, userId]);
      return ref;
    });
    if (cover === undefined) return false;
    await removeImage(this.files, cover);
    return true;
  }

  // ── 표지 (사용자가 올린 것만, 밖에서 받지 않음) ──────────────────────────
  // 표지만 바꾼 것은 "앱에서 고친 도서"(user_edited_at)로 치지 않는다 — 가져오기는 표지를 건드리지 않으므로.

  /** 없는 도서면 undefined, 표지가 없으면 null */
  private async coverRef(db: DbProvider, userId: string, id: string): Promise<string | null | undefined> {
    const rows = await db.query<{ cover_ref: string | null }>('SELECT cover_ref FROM media_books WHERE id = $1 AND user_id = $2', [id, userId]);
    return rows[0] && (rows[0].cover_ref ?? null);
  }

  async getCover(userId: string, id: string): Promise<{ data: Buffer; mime: string } | null> {
    const ref = await this.coverRef(this.db, userId, id);
    return ref ? readImage(this.files, ref) : null;
  }

  /** 표지를 넣거나 바꾼다 */
  async setCover(userId: string, id: string, data: Buffer, originalName: string): Promise<MediaBook | null> {
    if ((await this.coverRef(this.db, userId, id)) === undefined) return null;
    const ref = await putImage(this.files, data, originalName);
    let ok: boolean;
    try {
      ok = await this.replaceCover(userId, id, ref);
    } catch (err) {
      await removeImage(this.files, ref); // 표에 못 적었으면 방금 쓴 파일을 남기지 않음
      throw err;
    }
    return ok ? this.get(userId, id) : null;
  }

  async deleteCover(userId: string, id: string): Promise<MediaBook | null> {
    return (await this.replaceCover(userId, id, null)) ? this.get(userId, id) : null;
  }

  private async replaceCover(userId: string, id: string, ref: string | null): Promise<boolean> {
    const old = await this.db.transaction(async (tx) => {
      const cur = await this.coverRef(tx, userId, id);
      if (cur !== undefined) await tx.query('UPDATE media_books SET cover_ref = $1, updated_at = $2 WHERE id = $3 AND user_id = $4', [ref, nowIso(), id, userId]);
      return cur;
    });
    await removeImage(this.files, old === undefined ? ref : old); // 그 사이 도서가 지워졌으면 새 파일을 지움
    return old !== undefined;
  }

  /** 저장소 이동·백업이 쓰는 표지 목록 */
  async listCoverRefs(): Promise<string[]> {
    const rows = await this.db.query<{ cover_ref: string }>('SELECT cover_ref FROM media_books WHERE cover_ref IS NOT NULL');
    return rows.map((r) => String(r.cover_ref));
  }

  /** 애니를 가져온 뒤: 이 애니를 기다리던 도서를 붙인다 */
  async attachWaiting(userId: string, linkRef: string, workId: string): Promise<void> {
    await this.db.query('UPDATE media_books SET work_id = $1 WHERE user_id = $2 AND link_ref = $3 AND work_id IS NULL', [workId, userId, linkRef]);
  }
}
