import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { BookOwnership, BookType, MediaBook } from '../types/index.js';

// ── 도서 행 읽기 (작품 목록·상세와 도서 서비스가 함께 씀) ───────────────────

type Row = Record<string, unknown>;

const text = (v: unknown): string | null => (v == null ? null : String(v));
const int = (v: unknown): number | null => (v == null ? null : Number(v));
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v ?? ''));

function toBook(r: Row): MediaBook {
  return {
    id: String(r['id']),
    workId: text(r['work_id']),
    title: String(r['title']),
    bookType: text(r['book_type']) as BookType | null,
    isOriginal: r['is_original'] === true || r['is_original'] === 1,
    totalVolumes: int(r['total_volumes']),
    ownership: String(r['ownership']) as BookOwnership,
    ownedVolumes: int(r['owned_volumes']),
    ownedPaper: int(r['owned_paper']),
    ownedEbook: int(r['owned_ebook']),
    originalTitle: text(r['original_title']),
    author: text(r['author']),
    artist: text(r['artist']),
    originId: text(r['origin_id']),
    memo: text(r['memo']),
    coverVersion: text(r['cover_ref'])?.slice(-12) ?? null,
    sourceRef: text(r['source_ref']),
    userEditedAt: r['user_edited_at'] == null ? null : iso(r['user_edited_at']),
    createdAt: iso(r['created_at']),
    updatedAt: iso(r['updated_at']),
  };
}

/** 사용자의 도서 — 원작이 먼저, 그다음 넣은 순서 */
export async function readBooks(db: DbProvider, userId: string, where: { id?: string; workId?: string; search?: string } = {}): Promise<MediaBook[]> {
  const params: unknown[] = [userId];
  let sql = 'SELECT * FROM media_books WHERE user_id = $1';
  if (where.id) sql += ` AND id = $${params.push(where.id)}`;
  if (where.workId) sql += ` AND work_id = $${params.push(where.workId)}`;
  if (where.search) sql += ` AND search_key LIKE $${params.push(`%${where.search}%`)}`;
  const rows = (await db.query<Row>(`${sql} ORDER BY created_at, id`, params)).map(toBook);
  return [...rows.filter((b) => b.isOriginal), ...rows.filter((b) => !b.isOriginal)];
}
