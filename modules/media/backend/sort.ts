import type { BookSort, MediaBook, MediaWorkSummary, WorkSort } from '../types/index.js';

// ── 목록 정렬 ─────────────────────────────────────────────────────────
//
// DB 의 ORDER BY 를 쓰지 않는다 — SQLite 와 PostgreSQL(설치마다 다른 collation)의 가나다 순서가 서로 달라서.
// 제목: 한글 → 영문 → 일본어(가나·한자) → 그 밖의 글자 → 숫자 → 글자 없는 제목. 앞의 괄호·기호는 건너뛰고, 숫자는 크기로(2기 < 10기).

const OPTIONS: Intl.CollatorOptions = { numeric: true, ignorePunctuation: true, sensitivity: 'base' };
const korean = new Intl.Collator('ko', OPTIONS);
const japanese = new Intl.Collator('ja', OPTIONS);
const JAPANESE = 2;

function scriptRank(title: string): number {
  const first = /[\p{L}\p{N}]/u.exec(title)?.[0];
  if (!first) return 5;
  if (/\p{Script=Hangul}/u.test(first)) return 0;
  if (/\p{Script=Latin}/u.test(first)) return 1;
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(first)) return JAPANESE;
  return /\p{N}/u.test(first) ? 4 : 3;
}

export function compareTitles(a: string, b: string): number {
  const rank = scriptRank(a);
  const diff = rank - scriptRank(b);
  if (diff !== 0) return diff;
  return (rank === JAPANESE ? japanese : korean).compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

const newest = (a: string, b: string): number => (a > b ? -1 : a < b ? 1 : 0);

const titleOf = (w: MediaWorkSummary): string => w.titleKo ?? w.titleJa ?? w.titleEn ?? '';
const byTitle = (a: MediaWorkSummary, b: MediaWorkSummary): number => compareTitles(titleOf(a), titleOf(b));

/** 연도를 모르는 작품은 어느 쪽이든 맨 뒤 */
function byYear(sign: 1 | -1) {
  return (a: MediaWorkSummary, b: MediaWorkSummary): number => {
    const [x, y] = [a.infoBrief?.year ?? null, b.infoBrief?.year ?? null];
    if (x === null || y === null) return Number(x === null) - Number(y === null);
    return sign * (x - y);
  };
}

const WORKS: Record<WorkSort, (a: MediaWorkSummary, b: MediaWorkSummary) => number> = {
  updated: (a, b) => newest(a.updatedAt, b.updatedAt),
  title: byTitle,
  title_desc: (a, b) => byTitle(b, a),
  added: (a, b) => newest(a.createdAt, b.createdAt),
  added_old: (a, b) => newest(b.createdAt, a.createdAt),
  year: byYear(-1),
  year_old: byYear(1),
};

export function sortWorks(list: MediaWorkSummary[], sort: WorkSort): MediaWorkSummary[] {
  return [...list].sort((a, b) => WORKS[sort](a, b) || byTitle(a, b));
}

const BOOKS: Record<BookSort, (a: MediaBook, b: MediaBook) => number> = {
  title: (a, b) => compareTitles(a.title, b.title),
  title_desc: (a, b) => compareTitles(b.title, a.title),
  added: (a, b) => newest(a.createdAt, b.createdAt),
  added_old: (a, b) => newest(b.createdAt, a.createdAt),
  updated: (a, b) => newest(a.updatedAt, b.updatedAt),
};

export function sortBooks(list: MediaBook[], sort: BookSort): MediaBook[] {
  return [...list].sort((a, b) => BOOKS[sort](a, b) || compareTitles(a.title, b.title));
}
