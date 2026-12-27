import { createHash } from 'node:crypto';

import type { BookOwnership, BookType } from '../../types/index.js';
import type { ImportBookRecord, ImportNote, ImportOrigin } from '../../types/import.js';
import { normalizeSearch } from '../search.js';
import { dedupeNotes, splitOutside } from './interpret.js';
import { blocksToText, plainText, type ItemBlock } from './markdown.js';
import type { NotionDatabase, NotionRow } from './notion-files.js';

// ── 노션의 도서 기록 → 도서 ─────────────────────────────────────────────
//
// 도서가 적혀 있는 자리 세 곳:
// 1) 애니 표의 '도서 보유 상태 (ebook 포함)' — '(도서) 총 8권 중 2권 보유 / (ebook) 총 8권 중 0권 보유', '만화책 1~6권 보유'
//    목차 표시 [ Book ✅ / 🏷️ / ❌ ] 는 구매 완료 / 구매 예정 / 예정 없음 (노션 페이지의 "목차 표시 태그 안내")
// 2) 도서·웹툰 목록 — 애니가 없는 도서
// 3) 도서 데이터베이스 — '본편 - 3권' 처럼 한 권이 한 행 → 같은 제목·종류끼리 묶어 총 권수·보유 권수로
//    보유 칸('e북 여부')은 오너가 가지고 있는지(e북 포함)라서, 종이책인지 전자책인지는 나누지 않는다
// 원문에 없는 권수는 null(미상). '총 -권 중 0권'처럼 아무것도 알 수 없으면 도서를 만들지 않는다.

export interface ParsedBookRecord extends ImportBookRecord {
  hash: string;
}

/** 도서가 붙을 애니 */
export interface BookOwner {
  sourceRef: string;
  origin: ImportOrigin;
  section: string;
  title: string;
  keys: Set<string>;
  /** 오리지널 애니메이션이면 도서는 원작이 아니라 관련 도서 */
  originalAnimation: boolean;
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const EMPTY = /^[-–—.·\s]*$/;

const TYPES: [BookType, RegExp][] = [
  ['light_novel', /라노벨|라이트\s*노[벨밸]|light\s*novel/i],
  ['webtoon', /웹툰|webtoon/i],
  ['manga', /만화(?:책)?|코믹스?|comics?|manga/i],
  ['other', /팬북|화집|가이드북|설정집|일러스트집|fan\s*book|art\s*book/i],
  ['novel', /소설(?:책)?|novel/i],
];
/** 본편이 아닌 도서 */
const RELATED = /앤솔러지|앤솔로지|アンソロジー|anthology|스핀\s*오프|외전|번외|팬북|화집|가이드북|설정집/i;
/** 제목이 아니라 '본편'이라는 뜻의 말 */
const MAIN_WORD = /^(본편|원작|도서|책|단행본|전편|전권|전부|모두|전체)$/;

export function bookTypeOf(text: string): BookType | null {
  return TYPES.find(([, re]) => re.test(text))?.[0] ?? null;
}

/** 글이 종류로 시작할 때만 ('가짜코믹스에서 봄' 같은 곳 이름은 종류가 아니다) */
function leadingType(line: string): BookType | null {
  const head = /^([^/(:]{1,12}?)\s*(?:[/(:]|$)/.exec(line)?.[1] ?? '';
  return TYPES.find(([, re]) => re.exec(head)?.index === 0)?.[0] ?? null;
}

/** 도서 제목에는 '… 시리즈'를 붙이지 않는다 */
const seriesless = (title: string): string => title.replace(/\s*(시리즈|series)$/i, '') || title;

interface Draft {
  label: string | null;
  bookType: BookType | null;
  total: number | null;
  ownership: BookOwnership;
  owned: number | null;
  paper: number | null;
  ebook: number | null;
  memo: string[];
}

/** '만화책 1~6권' → 종류 manga, 이름 없음 · '소설 앤솔러지' → 종류 novel, 이름 '소설 앤솔러지' */
function readLabel(text: string): { label: string | null; bookType: BookType | null } {
  const s = text.replace(/\d+\s*[~∼–-]\s*\d+\s*권|\d+\s*권|총/g, ' ').replace(/^[\s:·-]+|[\s:·-]+$/g, '').replace(/\s+/g, ' ');
  const bookType = bookTypeOf(s);
  const re = TYPES.find(([t]) => t === bookType)?.[1];
  const rest = (re ? s.replace(re, ' ') : s).replace(/\s+/g, ' ').trim();
  return { bookType, label: rest === '' || MAIN_WORD.test(rest) ? (s === '단행본' ? s : null) : s };
}

const COUNTED = /^(.*?)(?:총\s*)?(-|\d+)\s*(?:\(([^()]*)\))?\s*권\s*(?:\(([^()]*)\))?\s*중\s*(-|\d+)\s*권(.*)$/;
const HAVE = /보유|구매|소장|구입/;
const NOT = /없|않|안\s|못/;

/** 도서 보유 칸 하나를 읽는다 */
export function interpretBookCell(text: string): { drafts: Draft[]; notes: ImportNote[] } {
  const drafts: Draft[] = [];
  const notes: ImportNote[] = [];
  const draft = (label: string | null, bookType: BookType | null): Draft => {
    // 종이·전자를 따로 적은 같은 도서는 하나로
    const found = drafts.find((d) => d.label === label && (d.bookType === bookType || (label === null && (d.bookType === null || bookType === null))));
    if (found) {
      found.bookType ??= bookType;
      return found;
    }
    const d: Draft = { label, bookType, total: null, ownership: 'none', owned: null, paper: null, ebook: null, memo: [] };
    drafts.push(d);
    return d;
  };
  let mark: string | null = null;
  for (const rawLine of plainText(text).split('\n')) {
    const m = /^\s*(✅|❌|🏷️?)?\s*[│|]?\s*(.*)$/u.exec(rawLine)!;
    if (m[1]) mark = m[1];
    let line = m[2]!.replace(/^[\s\u3000│]+/, '').trim();
    if (EMPTY.test(line)) continue;
    const bracket = /^\[(.*)\]$/.exec(line);
    if (bracket) {
      // '[ 만화, 소설 구매 예정 / 전자책 구매 안 함 ]'
      for (const seg of bracket[1]!.split('/')) {
        if (!/예정/.test(seg) || NOT.test(seg)) {
          if (!NOT.test(seg)) notes.push({ level: 'info', code: 'unread', text: line });
          continue;
        }
        for (const word of seg.split(',')) {
          const d = draft(null, bookTypeOf(word));
          if (d.ownership === 'none') d.ownership = 'planned';
        }
      }
      continue;
    }
    const kind = /^\((도서|책|book|e-?book|e북|전자책|web)\)\s*/i.exec(line);
    if (kind) line = line.slice(kind[0].length);
    if (kind && /web/i.test(kind[1]!)) {
      notes.push({ level: 'info', code: 'unread', text: rawLine.trim() });
      continue;
    }
    const format: 'paper' | 'ebook' | null = !kind ? null : /e-?book|e북|전자책/i.test(kind[1]!) ? 'ebook' : 'paper';
    for (const seg of splitOutside(line, '/')) {
      if (EMPTY.test(seg)) continue;
      const counted = COUNTED.exec(seg.trim());
      if (counted) {
        const total = counted[2] === '-' ? null : Number(counted[2]);
        const owned = counted[5] === '-' ? null : Number(counted[5]);
        if (total === null && !owned) continue; // '총 -권 중 0권' — 아는 것이 없음
        const name = readLabel(counted[1]!);
        const tail = counted[6]!;
        const d = draft(name.label, name.bookType ?? bookTypeOf(/\[([^\]]*)\]/.exec(tail)?.[1] ?? ''));
        if (d.total === null) d.total = total;
        else if (total !== null && total !== d.total) d.memo.push(`${format === 'ebook' ? 'e북 ' : ''}총 ${total}권`);
        for (const extra of [counted[3], counted[4], /\(([^()]*)\)/.exec(tail)?.[1]]) if (extra && !d.memo.includes(extra.trim())) d.memo.push(extra.trim());
        if (owned !== null) {
          if (format) d[format] = owned;
          d.owned = Math.max(d.owned ?? 0, owned);
          if (owned > 0) d.ownership = 'owned';
        }
        continue;
      }
      if (/예정/.test(seg) && !NOT.test(seg)) {
        const d = draft(null, bookTypeOf(seg));
        if (d.ownership === 'none') d.ownership = 'planned';
        if (mark === '✅') notes.push({ level: 'unresolved', code: 'owned_unclear', text: rawLine.trim() });
        continue;
      }
      if (HAVE.test(seg) && !NOT.test(seg)) {
        const r = /(\d+)\s*[~∼–-]\s*(\d+)\s*권/.exec(seg);
        const one = /(\d+)\s*권/.exec(seg);
        const n = r ? Number(r[2]) - Number(r[1]) + 1 : one ? Number(one[1]) : null;
        const name = readLabel(seg.replace(/\s*(보유|구매|소장|구입)\s*(중|완료)?\s*$/, ''));
        const d = draft(name.label, name.bookType);
        d.ownership = 'owned';
        if (n !== null && n > 0) {
          if (format) d[format] = n;
          d.owned = Math.max(d.owned ?? 0, n);
        } else if (d.owned === 0) d.owned = null;
        if (/전편|전권|전부|모두/.test(seg)) d.memo.push(seg.trim());
        if (mark === '❌') notes.push({ level: 'unresolved', code: 'owned_unclear', text: rawLine.trim() });
        continue;
      }
      if (/도서.*없/.test(seg)) continue; // '관련한 도서는 없습니다'
      notes.push({ level: mark === '✅' ? 'unresolved' : 'info', code: mark === '✅' ? 'owned_unclear' : 'unread', text: seg.trim() });
    }
  }
  return { drafts, notes };
}

/** 권수가 서로 맞지 않으면 아는 것만 남기고 알린다 */
function finish(d: Draft, notes: ImportNote[]): Pick<ImportBookRecord, 'totalVolumes' | 'ownership' | 'ownedVolumes' | 'ownedPaper' | 'ownedEbook'> {
  let total = d.total;
  if (total !== null && (d.owned ?? 0) > total) {
    notes.push({ level: 'unresolved', code: 'count_mismatch', text: `${d.owned} > ${total}` });
    total = null;
  }
  const have = d.ownership === 'owned';
  return {
    totalVolumes: total,
    ownership: d.ownership,
    ownedVolumes: have ? d.owned : 0,
    ownedPaper: have ? d.paper : null,
    ownedEbook: have ? d.ebook : null,
  };
}

/** 애니 표의 도서 보유 칸 → 도서들. 만들 도서가 없으면 읽다가 남긴 것을 애니 쪽에 돌려준다 */
export function booksFromCell(
  text: string,
  owner: BookOwner & { marks: { mark: string; raw: string }[]; about: string },
): { books: ParsedBookRecord[]; notes: ImportNote[] } {
  const { drafts, notes } = interpretBookCell(text);
  const mark = owner.marks[0];
  if (mark?.mark === '🏷') {
    if (drafts.length === 0) drafts.push({ label: null, bookType: null, total: null, ownership: 'planned', owned: null, paper: null, ebook: null, memo: [] });
    else if (drafts.every((d) => d.ownership === 'none')) drafts[0]!.ownership = 'planned';
  } else if (mark?.mark === '✅' && !drafts.some((d) => d.ownership === 'owned')) notes.push({ level: 'unresolved', code: 'owned_unclear', text: mark.raw });
  else if (mark?.mark === '❌' && drafts.some((d) => d.ownership === 'owned')) notes.push({ level: 'info', code: 'toc_mismatch', text: mark.raw });
  if (drafts.length === 0) return { books: [], notes: dedupeNotes(notes) };

  // 발행 상황에 '소설 (원작)' 처럼 적혀 있으면 종류를 채운다
  const stated = /(?:^|\n)[\s-]*([^\n(]{1,20}?)\s*\(\s*원작\s*\)/.exec(owner.about)?.[1];
  const raw = [owner.title, mark?.raw, plainText(text)].filter(Boolean).join('\n');
  const books = drafts.map((d, i): ParsedBookRecord => {
    const own: ImportNote[] = i === 0 ? [...notes] : [];
    const main = d.label === null || (i === 0 && MAIN_WORD.test(d.label));
    const counts = finish(d, own);
    const isOriginal = !owner.originalAnimation && main && !RELATED.test(d.label ?? '');
    return {
      sourceRef: `${owner.sourceRef}/b:${normalizeSearch(`${d.bookType ?? ''}${d.label ?? ''}`) || 'main'}`,
      origin: owner.origin,
      section: owner.section,
      title: cut(main ? seriesless(owner.title) : `${seriesless(owner.title)} ${d.label}`, 300),
      bookType: d.bookType ?? (main && isOriginal && stated ? bookTypeOf(stated) : null),
      isOriginal,
      ...counts,
      memo: d.memo.length > 0 ? d.memo.join('\n') : null,
      link: { sourceRef: owner.sourceRef, title: owner.title, reason: 'record' },
      notes: dedupeNotes(own),
      raw,
      hash: sha(JSON.stringify([text, mark?.mark ?? '', owner.title, stated ?? ''])),
    };
  });
  return { books, notes: [] };
}

// ── 도서·웹툰 목록 ────────────────────────────────────────────────────

export function bookFromListItem(item: ItemBlock, section: string, grouped: boolean, ref: (title: string) => string): ParsedBookRecord {
  const text = plainText(item.text);
  const rated = /^(.*?)\s*\/\s*([^/]*(?:관람가|이용가).*)$/.exec(text);
  const title = cut(rated ? rated[1]! : text, 300);
  const lines = blocksToText(item.children).split('\n').map((l) => l.replace(/^[\s-]+/, '').trim()).filter(Boolean);
  const d: Draft = { label: null, bookType: null, total: null, ownership: 'none', owned: null, paper: null, ebook: null, memo: [] };
  const memo: string[] = rated ? [rated[2]!.trim()] : [];
  let haveType: BookType | null = null;
  for (const line of lines) {
    const have = HAVE.test(line) && !NOT.test(line) && !/예정/.test(line) ? interpretBookCell(line).drafts.find((x) => x.ownership === 'owned') : undefined;
    if (have && d.ownership !== 'owned') [d.ownership, d.owned] = ['owned', have.owned];
    if (have) haveType ??= have.bookType;
    memo.push(line);
    // '라노벨 / 2020. 01 발매' 처럼 줄 앞에 적은 종류
    if (!HAVE.test(line)) d.bookType ??= leadingType(line);
  }
  // 제목이 종류 하나를 뜻할 때만 따른다 ('웹툰 (단행본 포함)' 은 웹툰, '도서 (만화, 소설)' 은 모름)
  if (!grouped) d.bookType ??= bookTypeOf(section.replace(/\([^)]*\)|\[[^\]]*\]/g, ' '));
  // '만화책 1~2권 보유' — 웹툰 목록에 있는 작품의 단행본일 수 있어서 마지막에 본다
  d.bookType ??= haveType;
  const notes: ImportNote[] = [];
  return {
    sourceRef: ref(title),
    origin: 'list',
    section,
    title,
    bookType: d.bookType,
    isOriginal: true,
    ...finish(d, notes),
    memo: memo.length > 0 ? cut(memo.join('\n'), 5000) : null,
    link: null,
    notes,
    raw: cut(blocksToText([item]), 20_000),
    hash: sha(item.raw),
  };
}

// ── 도서 데이터베이스 ─────────────────────────────────────────────────

const VOLUME = /^(.*?)[\s\-–—:·]*(?:제\s*)?(\d{1,4})\s*권$/;
const YES = /^(yes|true|o|○|✅|예|네|보유.*|구매\s*완료|소장.*)$/i;

/** 데이터베이스 이름에서 작품 이름만 ('가짜 작품 도서 DB' → '가짜 작품') */
const databaseSubject = (title: string): string => title.replace(/\s*(도서|책|서적|만화|소설)?\s*(DB|데이터베이스|목록|리스트|list)?\s*$/i, '').trim();

export function booksFromDatabase(db: NotionDatabase, rows: NotionRow[], owner: BookOwner | null): ParsedBookRecord[] {
  const column = (re: RegExp) => db.columns.slice(1).find((c) => re.test(c)) ?? null;
  const cols = {
    owned: column(/보유|소장|구매|own/i) ?? column(/e\s*-?\s*북|e-?book|전자책/i),
    type: column(/분류|종류|유형|type|genre/i),
    korea: column(/(한국|국내|KR).*(발매|출간|발행)/i),
    memo: column(/비고|메모|memo|note/i),
  };
  const groups = new Map<string, { base: string; type: string; rows: { row: NotionRow; volume: number | null }[] }>();
  for (const row of rows) {
    const m = VOLUME.exec(row.title);
    const base = (m ? m[1]! : row.title).trim();
    const type = cols.type ? (row.props.get(cols.type) ?? '') : '';
    const key = `${normalizeSearch(base)}|${normalizeSearch(type)}`;
    const g = groups.get(key) ?? { base, type, rows: [] };
    g.rows.push({ row, volume: m ? Number(m[2]) : null });
    groups.set(key, g);
  }
  const subject = seriesless(owner?.title ?? databaseSubject(db.title));
  const subjectKey = normalizeSearch(subject);
  return [...groups].map(([key, g]): ParsedBookRecord => {
    const main = g.base === '' || MAIN_WORD.test(g.base);
    // 같은 권을 두 번 적은 행은 한 번만 센다
    const volumes = new Map(g.rows.map((r, i) => [r.volume ?? `row-${i}`, r]));
    for (const r of g.rows) if (r.volume !== null && cols.owned && YES.test(r.row.props.get(cols.owned) ?? '')) volumes.set(r.volume, r);
    const list = [...volumes.values()];
    const owned = cols.owned ? list.filter((r) => YES.test(r.row.props.get(cols.owned!) ?? '')).length : 0;
    const korea = cols.korea ? list.filter((r) => (r.row.props.get(cols.korea!) ?? '') !== '').length : null;
    const memo = [korea !== null && korea < list.length ? `한국 발매 ${korea}권` : null, bookTypeOf(g.type) === 'other' || (g.type && !bookTypeOf(g.type)) ? g.type : null];
    if (g.rows.length === 1 && cols.memo) memo.push(g.rows[0]!.row.props.get(cols.memo) ?? null);
    const named = main ? subject : subjectKey !== '' && !normalizeSearch(g.base).includes(subjectKey) && owner ? `${subject} ${g.base}` : g.base;
    return {
      sourceRef: `notion:${db.id}#b:${key}`,
      origin: 'database',
      section: db.title,
      title: cut(named || db.title, 300),
      bookType: bookTypeOf(g.type) ?? bookTypeOf(g.base),
      isOriginal: owner ? main && !owner.originalAnimation : !RELATED.test(g.base),
      totalVolumes: list.length,
      ownership: owned > 0 ? 'owned' : 'none',
      ownedVolumes: owned,
      ownedPaper: null,
      ownedEbook: null,
      memo: memo.filter(Boolean).join('\n') || null,
      link: owner ? { sourceRef: owner.sourceRef, title: owner.title, reason: 'database' } : null,
      notes: [],
      raw: cut([db.columns.join(' | '), ...g.rows.map(({ row }) => [row.title, ...db.columns.slice(1).map((c) => row.props.get(c) ?? '')].join(' | '))].join('\n'), 20_000),
      hash: sha(g.rows.map(({ row }) => [row.title, ...[...row.props].map(([k, v]) => `${k}: ${v}`).sort()].join('\n')).sort().join('\n\n')),
    };
  });
}

/** 이름으로 애니를 짐작할 때 쓰는 이름들 (도서 DB 이름도 봄) */
export function bookLinkKeys(b: ImportBookRecord): Set<string> {
  const names = b.origin === 'database' ? [databaseSubject(b.section), b.title] : [b.title];
  return new Set(names.map((n) => normalizeSearch(seriesless(n))).filter((k) => k.length > 1));
}
