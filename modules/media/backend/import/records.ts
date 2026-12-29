import { createHash } from 'node:crypto';

import type { WatchStatus, WorkKind } from '../../types/index.js';
import type { ImportNote, ImportOrigin, ImportOwned, ImportRecord, ImportSkipReason, ImportUnsupported } from '../../types/import.js';
import { normalizeSearch } from '../search.js';
import {
  dedupeNotes,
  interpretLinks,
  interpretOwned,
  interpretWatch,
  mentionsWatching,
  parseDate,
  parseDateRange,
  parseEntryName,
  parseEntryNames,
  type EntryRef,
  type WatchContext,
} from './interpret.js';
import { bookFromListItem, bookLinkKeys, booksFromCell, booksFromDatabase, type BookOwner, type ParsedBookRecord as ParsedBook } from './books.js';
import { blocksToText, isWebUrl, parseInline, parseMarkdown, plainText, type Block, type ItemBlock } from './markdown.js';
import type { NotionDatabase, NotionExport, NotionPage, NotionRow } from './notion-files.js';

// ── 노션 페이지·데이터베이스 → 작품 기록 ────────────────────────────────
//
// 작품이 적혀 있을 수 있는 자리를 모두 본다:
// 1) 페이지 안 번호 목록 + 2칸 표 ('후기'·'시청 여부'·'도서 보유' … ) — 목차가 있으면 그 태그도 붙임
// 2) 페이지 안 글머리표 목록 ('시청 예정'·'시청 보류' 같은 제목 아래)
// 3) 데이터베이스(CSV) 행 + 행 페이지 본문
// 4) 표가 있는 작품 페이지 하나
// 도서(표의 '도서 보유 상태', 도서·웹툰 목록, 도서 데이터베이스)는 작품과 따로 모아 애니에 붙인다 — ./books.ts
// 여기에 들지 않는 것(제외 목록·다른 페이지·첨부)은 unsupported 로 빠짐없이 알린다.

export interface ParsedRecord extends ImportRecord {
  /** 노션 원문의 지문 — 다시 가져올 때 바뀌었는지 봄 */
  hash: string;
}

export interface ParsedExport {
  records: ParsedRecord[];
  books: ParsedBook[];
  unsupported: ImportUnsupported[];
}

const MEMO_MAX = 5000;
const REVIEW_MAX = 50_000;
const RAW_MAX = 20_000;
const HANGUL = /[가-힣ㄱ-ㅎㅏ-ㅣ]/;
const JAPANESE = /[ぁ-ゖァ-ヺ一-龯々〆]/;

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const isItem = (b: Block): b is ItemBlock => b.type === 'item';

// ── 제목 ─────────────────────────────────────────────────────────────

export interface Titles {
  titleKo: string | null;
  titleJa: string | null;
  titleEn: string | null;
  aliases: string[];
}

/** '별빛 우체국 (星あかり郵便局)' → 한·일 제목. 한글 괄호는 별칭으로도 남긴다 */
export function parseTitles(input: string): Titles {
  const full = cut(input.replace(/\s+/g, ' ').trim(), 300);
  const t: Titles = { titleKo: null, titleJa: null, titleEn: null, aliases: [] };
  const m = /^(.*\S)\s*(?:\(([^()]*)\)|\[([^[\]]*)\])$/.exec(full);
  let main = full;
  const inner = m ? (m[2] ?? m[3] ?? '').trim() : '';
  if (m && /^(TVA|TV|OVA|OAD)$/i.test(inner)) main = m[1]!;
  else if (m && inner !== '') {
    const head = m[1]!;
    const parts = inner.split('/').map((x) => x.trim()).filter(Boolean);
    if (parts.every((x) => !HANGUL.test(x) && !x.startsWith('※')) && HANGUL.test(head)) {
      main = head;
      for (const x of parts) {
        if (JAPANESE.test(x)) t.titleJa ??= x;
        else if (/[a-z]/i.test(x)) t.titleEn ??= x;
      }
    } else if (!HANGUL.test(head) && HANGUL.test(inner)) {
      main = head;
      t.titleKo = inner;
    } else t.aliases.push(head, inner);
  }
  if (HANGUL.test(main)) t.titleKo ??= main;
  else if (JAPANESE.test(main)) t.titleJa ??= main;
  else t.titleEn ??= main;
  return t;
}

/** 같은 작품인지 볼 때 쓰는 이름들 ('… 시리즈'는 뗌). 이것이 같아도 합치지 않고 "중복 후보"로만 보여 준다 */
export function titleKeys(t: Titles): Set<string> {
  const out = new Set<string>();
  for (const s of [t.titleKo, t.titleJa, t.titleEn, ...t.aliases]) {
    const k = normalizeSearch((s ?? '').replace(/\s*(시리즈|series)$/i, ''));
    if (k.length > 1) out.add(k);
  }
  return out;
}

export const displayTitle = (t: Titles): string => t.titleKo ?? t.titleJa ?? t.titleEn ?? '';

// ── 태그 ([ TOP Pick ] [ 1기 END ] …) ────────────────────────────────────

interface Tags {
  categories: string[];
  tags: string[];
  aired: EntryRef[];
  upcoming: WatchContext['upcoming'];
  /** 'Episode'·'Book'·'Goods' 표시 */
  marks: { type: 'episodes' | 'paper_book' | 'goods'; mark: string; raw: string }[];
  /** 판권 등 그 밖의 태그 — 메모로 */
  other: string[];
  notes: ImportNote[];
}

const TAG = /\[\s+(.+?)\s+\]/g;

function readTags(text: string): Tags {
  const out: Tags = { categories: [], tags: [], aired: [], upcoming: [], marks: [], other: [], notes: [] };
  for (const m of text.matchAll(TAG)) {
    const inner = m[1]!.trim();
    const raw = `[ ${inner} ]`;
    const mark = /^(episode|book|goods)\b.*?(✅|❌|🏷)/iu.exec(inner);
    if (mark) {
      const word = mark[1]!.toLowerCase();
      out.marks.push({ type: word === 'episode' ? 'episodes' : word === 'book' ? 'paper_book' : 'goods', mark: mark[2]!, raw });
      continue;
    }
    if (/pick$/i.test(inner) || /^hot$/i.test(inner)) {
      out.categories.push(inner);
      continue;
    }
    if (/^(original animation|new|event|watch party)$/i.test(inner)) {
      out.tags.push(inner);
      continue;
    }
    const state = /^(.*?)\s*(END|WAIT|ON\s?AIR|LIVE)\s*(?:\(.*\))?$/i.exec(inner);
    if (state && !/copyright|monopoly|radio/i.test(inner)) {
      const names = parseEntryNames(state[1]!);
      if (/^wait$/i.test(state[2]!)) {
        const refs = [...names.refs, ...names.unknown.map((u): EntryRef => ({ entryType: 'other', seqNumber: null, label: cut(u, 100), title: null, date: null }))];
        for (const ref of refs) out.upcoming.push({ ref, raw });
      } else {
        out.aired.push(...names.refs);
        for (const u of names.unknown) out.notes.push({ level: 'info', code: 'toc_only', text: u });
      }
      continue;
    }
    out.other.push(raw);
  }
  return out;
}

/** 표에 소장 내용이 없을 때 태그의 '구매 예정'만 남긴다. ✅ 인데 표에 없으면 확인하게 한다 */
function ownedFromMarks(tags: Tags, owned: ImportOwned[], notes: ImportNote[]): void {
  for (const m of tags.marks) {
    if (m.type === 'paper_book') continue; // 도서는 booksFromCell 이 봄
    const same = owned.filter((o) => o.itemType === m.type);
    if (m.mark === '✅' && !same.some((o) => o.owned)) notes.push({ level: 'unresolved', code: 'owned_unclear', text: m.raw });
    else if (m.mark === '❌' && same.some((o) => o.owned)) notes.push({ level: 'info', code: 'toc_mismatch', text: m.raw });
    else if (m.mark === '🏷' && same.length === 0) {
      owned.push({ itemType: m.type, entryKey: null, label: null, quantity: null, owned: false, store: null, memo: m.raw });
    }
  }
}

// ── 목차 ─────────────────────────────────────────────────────────────

interface TocEntry {
  kind: WorkKind;
  number: number;
  titles: Titles;
  text: string;
}

function readToc(blocks: Block[]): TocEntry[] {
  const out: TocEntry[] = [];
  let inside = false;
  let kind: WorkKind = 'series';
  let current: TocEntry | null = null;
  for (const b of blocks) {
    if (b.type === 'heading') {
      inside = /^(목차|contents|table of contents)$/i.test(plainText(b.text));
      continue;
    }
    if (!inside) continue;
    if (b.type !== 'text') {
      current = null;
      continue;
    }
    const parts = parseInline(b.text);
    const link = parts.find((p) => p.url !== null);
    const m = link ? /^\s*(\d+)\.\s*(.+)$/.exec(link.text) : null;
    if (m) {
      current = { kind, number: Number(m[1]), titles: parseTitles(m[2]!), text: parts.filter((p) => p !== link).map((p) => p.text).join('') };
      out.push(current);
    } else if (link) {
      kind = /영화|movie|film/i.test(link.text) ? 'movie' : 'series';
      current = null;
    } else if (current && b.text.replace(/\*/g, '').trim().startsWith('[')) current.text += `\n${plainText(b.text)}`;
  }
  return out;
}

function findToc(toc: TocEntry[], kind: WorkKind, number: number, titles: Titles): TocEntry | null {
  const keys = titleKeys(titles);
  return toc.find((t) => t.kind === kind && [...titleKeys(t.titles)].some((k) => keys.has(k))) ?? toc.find((t) => t.kind === kind && t.number === number) ?? null;
}

// ── 칸 이름 ───────────────────────────────────────────────────────────

type Field =
  | 'review' | 'status' | 'ownedEpisodes' | 'ownedBooks' | 'ownedGoods' | 'wiki' | 'ott' | 'link'
  | 'start' | 'end' | 'dates' | 'season' | 'total' | 'last' | 'rewatch' | 'type' | 'category' | 'tags'
  | 'titleJa' | 'titleEn' | 'alias' | 'memo';

/** 칸 이름 → 무엇인지 (앞이 먼저). 모르는 칸은 null → 메모로 남긴다 */
const FIELDS: [Field, RegExp][] = [
  ['ownedEpisodes', /(에피소드|episode).*(보유|구매|소장|own)/i],
  ['ownedBooks', /(도서|책|만화|소설|book).*(보유|구매|소장|own)/i],
  ['ownedGoods', /(굿즈|goods).*(보유|구매|소장|own)/i],
  ['review', /후기|감상|의견|리뷰|소감|review|comment|impression/i],
  ['rewatch', /회차|시청\s*횟수|재시청|몇\s*번|rewatch|times\s*watched/i],
  ['status', /시청\s*(여부|상태|현황)|^상태$|^(watch\s*)?status$/i],
  ['start', /시작|^start|started/i],
  ['end', /(완료|종료|끝|완주|시청)\s*(일|날|날짜)|finish|end\s*date|completed\s*on|watched\s*on/i],
  ['dates', /^(날짜|기간|시청\s*(날짜|기간)|dates?)$/i],
  ['last', /(본|마지막|현재).*(화|편|에피소드)|last\s*ep|progress|진행/i],
  ['total', /(전체|총)\s*(화|편|에피소드)|화\s*수|^에피소드$|episodes?$/i],
  ['season', /^(시즌|기수|기|season)$/i],
  ['wiki', /위키|wiki/i],
  ['ott', /스트리밍|\bott\b|streaming|플랫폼|platform/i],
  ['link', /링크|link|\burl\b|주소/i],
  ['type', /종류|유형|타입|형식|^분류$|type|kind|format/i],
  ['category', /추천|픽|pick/i],
  ['tags', /태그|장르|genre|tag/i],
  ['titleJa', /일본어|일어|원제|japanese|original\s*title/i],
  ['titleEn', /영어|영문|english/i],
  ['alias', /별칭|약칭|줄임|alias/i],
  ['memo', /메모|비고|memo|notes?$/i],
];

function fieldOf(name: string): Field | null {
  const s = plainText(name).replace(/\s+/g, ' ').trim();
  if (/방영|방송|발매|개봉/.test(s)) return null;
  return FIELDS.find(([, re]) => re.test(s))?.[0] ?? null;
}

const isRecordTable = (rows: string[][]): boolean => {
  const fields = rows.map((r) => fieldOf(r[0] ?? ''));
  return rows.every((r) => r.length === 2) && fields.includes('status') && (fields.includes('review') || fields.length >= 2);
};

// ── 기록 만들기 ───────────────────────────────────────────────────────

interface Draft {
  sourceRef: string;
  origin: ImportOrigin;
  section: string;
  kind: WorkKind;
  titles: Titles;
  tags: Tags;
  memo: string[];
  raw: string;
  hashSource: string;
}

function build(d: Draft, rest: Pick<ImportRecord, 'entries' | 'reviews' | 'owned' | 'links' | 'notes'>): ParsedRecord {
  const notes = [...rest.notes];
  const memo = [...d.memo, d.tags.other.join(' ')].map((s) => s.trim()).filter(Boolean).join('\n\n');
  if (memo.length > MEMO_MAX) notes.push({ level: 'unresolved', code: 'memo_truncated', text: cut(memo, 80) });
  return {
    sourceRef: d.sourceRef,
    origin: d.origin,
    section: d.section,
    kind: d.kind,
    ...d.titles,
    aliases: [...new Set(d.titles.aliases)].map((a) => cut(a, 200)).slice(0, 30),
    tags: [...new Set(d.tags.tags.map((t) => cut(t, 40)))].slice(0, 30),
    categories: [...new Set(d.tags.categories.map((c) => cut(c, 40)))],
    memo: memo === '' ? null : cut(memo, MEMO_MAX),
    entries: rest.entries,
    reviews: rest.reviews
      .filter((r) => !/^[-–—\s]*$/.test(r.body))
      .map((r) => {
        if (r.body.length > REVIEW_MAX) notes.push({ level: 'unresolved', code: 'memo_truncated', text: cut(r.body, 80) });
        return { ...r, body: cut(r.body, REVIEW_MAX) };
      }),
    owned: rest.owned.map((o) => ({ ...o, label: o.label && cut(o.label, 200), store: o.store && cut(o.store, 100) })),
    links: rest.links.map((l) => ({ ...l, label: l.label && cut(l.label, 100), version: l.version && cut(l.version, 100) })),
    notes: dedupeNotes(notes).map((n) => ({ ...n, text: cut(n.text, 500) })),
    raw: cut(d.raw, RAW_MAX),
    hash: sha(d.hashSource),
  };
}

/** 목록·표의 이름 → 출처 식별자. 번호는 바뀔 수 있어 쓰지 않는다 */
class Refs {
  private readonly used = new Map<string, number>();
  next(base: string): string {
    const n = (this.used.get(base) ?? 0) + 1;
    this.used.set(base, n);
    return n === 1 ? base : `${base}~${n}`;
  }
}

/** 2칸 표가 있는 기록 (번호 목록의 항목 또는 작품 페이지) */
function fromTable(
  base: Omit<Draft, 'tags' | 'memo' | 'raw'> & { tocText: string; rating: string | null },
  rows: string[][],
  others: Block[],
): { record: ParsedRecord; books: ParsedBook[] } {
  const tags = readTags(base.tocText);
  const notes = [...tags.notes];
  const memo: string[] = base.rating ? [base.rating] : [];
  const reviews: ImportRecord['reviews'] = [];
  const owned: ImportOwned[] = [];
  const links: ImportRecord['links'] = [];
  const titles = { ...base.titles };
  let status = '';
  const bookCells: string[] = [];
  for (const [name, value] of rows as [string, string][]) {
    const field = fieldOf(name);
    if (field === 'review') reviews.push({ key: reviews.length === 0 ? 'review' : `review-${reviews.length + 1}`, body: plainText(value, { urls: true }) });
    else if (field === 'status') status += `${status ? '\n' : ''}${value}`;
    else if (field === 'ownedBooks') bookCells.push(value);
    else if (field === 'ownedEpisodes' || field === 'ownedGoods') {
      const r = interpretOwned(field === 'ownedEpisodes' ? 'episodes' : 'goods', value);
      owned.push(...r.items);
      notes.push(...r.notes);
    } else if (field === 'wiki' || field === 'ott' || field === 'link') {
      const r = interpretLinks(field === 'link' ? 'other' : field, value);
      links.push(...r.links);
      notes.push(...r.notes);
    } else {
      const text = plainText(value, { urls: true });
      if (!/^[-\s]*$/.test(text)) memo.push(`${plainText(name).replace(/\s+/g, ' ')}: ${text}`);
    }
  }
  // 토글: 일본어 제목이 적혀 있으면 쓰고, 내용은 메모로
  for (const b of others) {
    if (b.type !== 'item') continue;
    const text = plainText(b.text);
    const ja = /(?:^|\n)일본어\s*[:：]\s*(.+)/.exec(text)?.[1] ?? (!HANGUL.test(text) && JAPANESE.test(text) && text.length <= 80 ? text : null);
    if (ja && JAPANESE.test(ja) && !/\d+\s*권/.test(ja)) {
      const [first, second] = ja.split('/').map((s) => s.trim());
      titles.titleJa ??= first ?? null;
      if (second && !JAPANESE.test(second)) titles.titleEn ??= second;
    }
  }
  const toggles = blocksToText(others);
  if (toggles) memo.push(toggles);
  const watch = interpretWatch(status, { kind: base.kind, aired: tags.aired, upcoming: tags.upcoming });
  ownedFromMarks(tags, owned, notes);
  const raw = [
    base.titles === titles ? displayTitle(titles) : displayTitle(base.titles),
    plainText(base.tocText),
    ...rows.map(([k, v]) => `${plainText(k ?? '').replace(/\s+/g, ' ')}: ${plainText(v ?? '', { urls: true })}`),
    toggles,
  ].filter(Boolean).join('\n');
  const b = booksFromCell(bookCells.join('\n'), {
    ...ownerOf(base.sourceRef, base.origin, base.section, titles, tags),
    marks: tags.marks.filter((m) => m.type === 'paper_book'),
    about: toggles,
  });
  notes.push(...b.notes);
  return { record: build({ ...base, titles, tags, memo, raw }, { entries: watch.entries, reviews, owned, links, notes: [...watch.notes, ...notes] }), books: b.books };
}

const ownerOf = (sourceRef: string, origin: ImportOrigin, section: string, titles: Titles, tags: Pick<Tags, 'tags'>): BookOwner => ({
  sourceRef,
  origin,
  section,
  title: displayTitle(titles),
  keys: titleKeys(titles),
  originalAnimation: tags.tags.some((t) => /^original animation$/i.test(t)),
});

// ── 목록 ('시청 예정' 등) ────────────────────────────────────────────────

type Intent = 'planned' | 'watching' | 'completed' | 'on_hold' | 'upcoming' | 'unclear' | 'excluded' | 'book';

/** 제목이 시청 목록을 뜻하는지 */
export function listIntent(heading: string): Intent | null {
  const s = plainText(heading).replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (/안내|공지|지원|구매|구독/.test(s)) return null;
  if (/제외/.test(s)) return 'excluded';
  if (/도서|라노벨|만화|소설|웹툰|\bbooks?\b|webtoon|manga|novel/i.test(s)) return 'book';
  if (/공개\s*(예정|날짜)|upcoming/i.test(s)) return 'upcoming';
  if (/시청\s*보류|on\s*hold|paused|dropped/i.test(s)) return 'on_hold';
  if (/작성\s*보류/.test(s)) return 'unclear';
  if (/시청\s*중|(currently\s*)?watching/i.test(s)) return /예정|작성|수정/.test(s) ? 'unclear' : 'watching';
  if (/시청\s*(예정|대기)|볼\s*것|판권\s*대기|to\s*watch|watch\s*list|planned/i.test(s)) return 'planned';
  if (/시청\s*완료|본\s*(애니|영화|작품)|\bwatched\b|completed/i.test(s)) return 'completed';
  return null;
}

const FALLBACK: Record<Exclude<Intent, 'excluded' | 'book'>, WatchStatus | null> = {
  planned: 'planned',
  upcoming: 'planned',
  watching: 'watching',
  completed: 'completed',
  on_hold: 'on_hold',
  unclear: null,
};

function fromListItem(item: ItemBlock, page: NotionPage, section: string, intent: keyof typeof FALLBACK, refs: Refs): ParsedRecord {
  const titles = parseTitles(plainText(item.text));
  const lines = blocksToText(item.children).split('\n').map((l) => l.replace(/^[\s-]+/, '').trim()).filter(Boolean);
  const tagLines = lines.filter((l) => /^\[\s/.test(l));
  const texts = lines.filter((l) => !/^\[\s/.test(l));
  const tags = readTags(tagLines.join('\n'));
  const notes = [...tags.notes];
  const all = [...tags.aired, ...tags.upcoming.map((u) => u.ref)];
  const kind: WorkKind = /^극장판/.test(displayTitle(titles)) || (all.length > 0 && all.every((r) => r.entryType === 'movie' && r.label === '영화')) ? 'movie' : 'series';
  let aired = tags.aired;
  if (intent === 'upcoming' && tags.upcoming.length > 0 && aired.length > 0) {
    // 나올 소식을 적은 목록 — 이미 나온 시즌을 봤는지는 여기서 알 수 없다
    notes.push({ level: 'info', code: 'toc_only', text: aired.map((a) => a.label).join(', ') });
    aired = [];
  }
  // '시청 예정 목록' 같은 소제목은 상태가 아니다
  const watchText = texts.filter((t) => mentionsWatching(t) && !/목록$/.test(t));
  const watch = interpretWatch(watchText.join('\n'), { kind, aired, upcoming: tags.upcoming, fallback: FALLBACK[intent] });
  return build(
    {
      sourceRef: refs.next(`notion:${page.id}#${normalizeSearch(section)}:${normalizeSearch(displayTitle(titles))}`),
      origin: 'list',
      section,
      kind,
      titles,
      tags,
      memo: [texts.join('\n')],
      raw: blocksToText([item]),
      hashSource: item.raw,
    },
    { entries: watch.entries, reviews: [], owned: [], links: [], notes: [...watch.notes, ...notes] },
  );
}

/** 토글 하나로 감싼 목록('< 펼쳐 보기 >', '그 밖')은 안쪽 항목을 꺼낸다 */
function unwrap(item: ItemBlock): ItemBlock[] {
  const inner = item.children.filter(isItem);
  const wrapper = /^<.*>$/.test(plainText(item.text)) || (!item.ordered && inner.some((c) => c.ordered));
  return wrapper && inner.length > 0 ? inner : [item];
}

// ── 페이지 ────────────────────────────────────────────────────────────

interface PageResult extends ParsedExport {
  /** 이 페이지의 기록 안에 링크된 데이터베이스 ID → 그 애니 */
  databaseOwners: Map<string, BookOwner>;
}

function readPage(page: NotionPage): PageResult {
  const blocks = parseMarkdown(page.body);
  const toc = readToc(blocks);
  const refs = new Refs();
  const records: ParsedRecord[] = [];
  const books: ParsedBook[] = [];
  const databaseOwners = new Map<string, BookOwner>();
  const unsupported: ImportUnsupported[] = [];
  const leftovers = new Map<string, string[]>();
  let heading = '';
  let section = '';
  let intent: Intent | null = null;

  const pageTable = blocks.find((b) => b.type === 'table' && isRecordTable(b.rows));
  if (pageTable?.type === 'table') {
    const others = blocks.filter((b) => b !== pageTable);
    const kind: WorkKind = /극장판|영화|movie/i.test(page.title) ? 'movie' : 'series';
    const one = fromTable(
        { sourceRef: `notion:${page.id}`, origin: 'page', section: page.title, kind, titles: parseTitles(page.title), hashSource: page.body, tocText: '', rating: null },
        pageTable.rows,
        others,
      );
    return { records: [one.record], books: one.books, unsupported, databaseOwners };
  }

  const keep = (text: string) => {
    if (text.trim() !== '') leftovers.set(heading, [...(leftovers.get(heading) ?? []), text]);
  };
  for (const b of blocks) {
    if (b.type === 'heading') {
      heading = plainText(b.text);
      section = heading;
      intent = listIntent(b.text);
      if (!leftovers.has(heading)) leftovers.set(heading, []);
      continue;
    }
    if (b.type === 'quote') {
      const q = listIntent(b.text);
      if (q) {
        section = plainText(b.text).split('\n')[0]!;
        intent = q;
      } else keep(plainText(b.text));
      continue;
    }
    if (b.type !== 'item') {
      keep(blocksToText([b]));
      continue;
    }
    const table = b.children.find((c) => c.type === 'table' && isRecordTable(c.rows));
    if (b.ordered && table?.type === 'table') {
      const kind: WorkKind = /영화|movie|film/i.test(section) ? 'movie' : 'series';
      const text = plainText(b.text);
      const rated = /^(.*?)\s*\/\s*([^/]*(?:관람가|이용가).*)$/.exec(text);
      const titles = parseTitles(rated ? rated[1]! : text);
      const found = findToc(toc, kind, records.filter((r) => r.origin === 'record' && r.kind === kind).length + 1, titles);
      if (found) {
        titles.titleJa ??= found.titles.titleJa;
        titles.titleEn ??= found.titles.titleEn;
      }
      const tocText = found?.text ?? '';
      const one = fromTable(
          {
            sourceRef: refs.next(`notion:${page.id}#${kind}:${normalizeSearch(displayTitle(titles))}`),
            origin: 'record',
            section,
            kind,
            titles,
            hashSource: `${b.raw}\n${tocText}`,
            tocText,
            rating: rated ? rated[2]!.trim() : null,
          },
          table.rows,
          b.children.filter((c) => c !== table),
        );
      records.push(one.record);
      books.push(...one.books);
      for (const m of b.raw.matchAll(/([0-9a-f]{32})(?:_all)?\.csv/gi)) {
        databaseOwners.set(m[1]!.toLowerCase(), ownerOf(one.record.sourceRef, 'database', section, one.record, readTags(tocText)));
      }
      continue;
    }
    if (intent === null) {
      keep(blocksToText([b]));
      continue;
    }
    for (const item of unwrap(b)) {
      if (plainText(item.text) === '') continue;
      if (intent === 'book') {
        // 'ETC' 처럼 묶음 안의 것은 제목의 종류(웹툰 등)를 따르지 않는다
        books.push(bookFromListItem(item, section, item !== b, (title) => refs.next(`notion:${page.id}#book:${normalizeSearch(title)}`)));
      } else if (intent === 'excluded') {
        unsupported.push({ reason: intent, title: cut(plainText(item.text), 200), section, count: 1, raw: cut(blocksToText([item]), RAW_MAX) });
      } else records.push(fromListItem(item, page, section, intent, refs));
    }
  }
  if (records.length === 0 && books.length === 0 && unsupported.length === 0) {
    return { records, books, databaseOwners, unsupported: [{ reason: 'page', title: page.title, section: page.path.split('/').slice(0, -1).pop() ?? null, count: 1, raw: cut(blocksToText(blocks), 4000) }] };
  }
  for (const [name, texts] of leftovers) {
    if (texts.length > 0) unsupported.push({ reason: 'section', title: name || page.title, section: page.title, count: 1, raw: cut(texts.join('\n'), 4000) });
  }
  return { records, books, unsupported, databaseOwners };
}

// ── 데이터베이스 ───────────────────────────────────────────────────────

const BOOK_COLUMN = /발매일|도서|저자|작가|출판|isbn|e\s*북|e-?book|권수/i;
const MEDIA_TITLE = /애니|영화|드라마|시청|anime|movie|watch/i;

function databaseKind(db: NotionDatabase): 'media' | 'book_database' | 'unknown_database' {
  const fields = db.columns.slice(1).map(fieldOf);
  if (db.columns.some((c) => BOOK_COLUMN.test(c)) && !fields.includes('review') && !fields.includes('status')) return 'book_database';
  const strong = fields.some((f) => f === 'status' || f === 'review' || f === 'last' || f === 'rewatch');
  const weak = fields.some((f) => f !== null && f !== 'memo' && f !== 'link');
  if (/도서|만화|소설|책|book/i.test(db.title) && !MEDIA_TITLE.test(db.title)) return 'book_database';
  return MEDIA_TITLE.test(db.title) ? (strong || weak ? 'media' : 'unknown_database') : strong && fields.some((f) => f === 'review' || f === 'last' || f === 'total' || f === 'rewatch' || f === 'season') ? 'media' : 'unknown_database';
}

/** '12', '12화', '12 eps' → 12. 숫자로 읽을 수 없으면 null */
function count(text: string): number | null {
  const m = /^\s*(\d{1,5})\s*(화|편|회|번|회차|eps?|episodes?|times)?\s*$/i.exec(text);
  return m ? Number(m[1]) : null;
}

/** 링크 칸이 주소만 적은 글이면 링크 모양으로 */
const linkify = (text: string): string => (parseInline(text).some((p) => p.url) ? text : text.replace(/https?:\/\/[^\s,]+/g, (u) => `[${new URL(u).hostname.replace(/^www\./, '')}](${u})`));

function fromRow(db: NotionDatabase, row: NotionRow, refs: Refs): { record: ParsedRecord; books: ParsedBook[] } {
  const titles = parseTitles(row.title);
  const values = new Map<Field, string>();
  const memo: string[] = [];
  const notes: ImportNote[] = [];
  const bad = (code: 'bad_date' | 'bad_number' | 'date_unassigned', text: string) => notes.push({ level: 'unresolved', code, text });
  for (const [name, value] of row.props) {
    const f = fieldOf(name);
    if (f === null || f === 'memo' || values.has(f)) memo.push(`${name}: ${plainText(value, { urls: true })}`);
    else values.set(f, value);
  }
  const get = (f: Field) => values.get(f) ?? '';
  const type = get('type');
  const kind: WorkKind = /영화|극장판|movie|film/i.test(type) || /^극장판/.test(row.title) || (type === '' && /영화|movie/i.test(db.title) && !/애니메이션\s*(,|·|&)/.test(db.title)) ? 'movie' : 'series';
  if (type && !/영화|극장판|movie|film|series|시리즈|tva?|애니/i.test(type)) memo.push(`${db.columns.find((c) => fieldOf(c) === 'type')}: ${type}`);
  if (get('titleJa')) titles.titleJa = cut(get('titleJa'), 300);
  if (get('titleEn')) titles.titleEn = cut(get('titleEn'), 300);
  if (get('alias')) titles.aliases.push(...get('alias').split(',').map((s) => s.trim()).filter(Boolean));

  // 항목: 시즌 칸 또는 제목 끝의 'n기'
  const season = get('season');
  const named = (season && (parseEntryName(season) ?? (count(season) !== null ? parseEntryName(`${count(season)}기`) : null))) || parseEntryName(/(\S*\d+\s*기)$/.exec(row.title)?.[1] ?? '') || [];
  if (season && named.length === 0) bad('bad_number', season);
  const status = get('status');
  const watch = interpretWatch(status, { kind, aired: named, upcoming: [], fallback: status === '' && (get('end') || get('last')) ? (get('end') ? 'completed' : 'watching') : null });
  notes.push(...watch.notes);

  // 화수·회차·날짜는 항목이 하나일 때만 붙인다 (어느 항목 것인지 지어내지 않음)
  const only = watch.entries.length === 1 ? watch.entries[0]! : null;
  const number = (f: 'total' | 'last'): number | null => {
    const text = get(f);
    if (text === '') return null;
    const n = count(text);
    if (n === null && !/^\s*\d+\s*\/\s*\d+/.test(text)) bad('bad_number', text);
    return n;
  };
  let total = number('total');
  let last = number('last');
  const of = /^\s*(\d+)\s*\/\s*(\d+)/.exec(get('last') || get('total'));
  if (of) [last, total] = [Number(of[1]), total ?? Number(of[2])];
  const span = parseDateRange(get('dates'));
  const start = parseDate(get('start')) ?? span.start;
  const end = parseDate(get('end')) ?? parseDateRange(get('end')).end ?? span.end;
  for (const f of ['start', 'end', 'dates'] as const) if (get(f) !== '' && parseDate(get(f)) === null) bad('bad_date', get(f));
  if (only) {
    if (total !== null) only.totalEpisodes = total;
    const run = only.runs[only.runs.length - 1];
    if (run) {
      if (last !== null) run.lastEpisode = last;
      else if (run.status === 'completed' && run.lastEpisode === null) run.lastEpisode = only.totalEpisodes;
      run.startedOn = start;
      if (run.status === 'completed') run.finishedOn = end ?? run.finishedOn;
      else if (end) bad('date_unassigned', get('end') || get('dates'));
    } else if (last !== null || start || end) bad('date_unassigned', [get('last'), get('start'), get('end'), get('dates')].filter(Boolean).join(' / '));
    const again = get('rewatch');
    if (again && run) {
      const n = count(again);
      if (n !== null && n >= 1 && n <= 50) {
        while (only.runs.length < n) only.runs.unshift({ status: 'completed', startedOn: null, finishedOn: null, startEpisode: null, lastEpisode: only.totalEpisodes, memo: null });
      } else {
        // 'N회차'는 숫자로 바꾸지 않는다
        run.memo = [run.memo, again].filter(Boolean).join('\n');
        notes.push({ level: 'info', code: 'repeat_unknown', text: again });
      }
    } else if (again) memo.push(again);
  } else if (total !== null || last !== null || start || end || get('rewatch')) {
    bad('date_unassigned', ['total', 'last', 'start', 'end', 'dates', 'rewatch'].map((f) => get(f as Field)).filter(Boolean).join(' / '));
  }

  const owned: ImportOwned[] = [];
  const links: ImportRecord['links'] = [];
  for (const [f, t] of [['ownedEpisodes', 'episodes'], ['ownedGoods', 'goods']] as const) {
    if (!get(f)) continue;
    const r = interpretOwned(t, get(f));
    owned.push(...r.items);
    notes.push(...r.notes);
  }
  for (const f of ['wiki', 'ott', 'link'] as const) {
    if (!get(f)) continue;
    const text = linkify(get(f));
    const r = interpretLinks(f === 'link' ? 'other' : f, text);
    links.push(...r.links.map((l) => (l.label ? l : { ...l, label: l.version, version: null })));
    notes.push(...r.notes);
    if (r.links.length === 0) memo.push(`${db.columns.find((c) => fieldOf(c) === f)}: ${plainText(text)}`);
  }
  const list = (f: Field) => get(f).split(',').map((s) => s.trim()).filter(Boolean);
  const reviews: ImportRecord['reviews'] = [];
  if (get('review')) reviews.push({ key: 'review', body: plainText(get('review'), { urls: true }) });
  const body = blocksToText(parseMarkdown(row.body));
  if (body) reviews.push({ key: 'page', body });
  const props = [...row.props].map(([k, v]) => `${k}: ${v}`).join('\n');
  const sourceRef = row.pageId ? `notion:${row.pageId}` : refs.next(`notion:${db.id}#${normalizeSearch(row.title)}`);
  const b = booksFromCell(get('ownedBooks'), { ...ownerOf(sourceRef, 'database', db.title, titles, { tags: list('tags') }), marks: [], about: '' });
  notes.push(...b.notes);
  const record = build(
    {
      sourceRef,
      origin: 'database',
      section: db.title,
      kind,
      titles,
      tags: { categories: list('category'), tags: list('tags'), aired: [], upcoming: [], marks: [], other: [], notes: [] },
      memo,
      raw: [row.title, props, row.body].filter(Boolean).join('\n'),
      // 보기에 따라 칸 순서가 달라져도 같은 지문
      hashSource: [row.title, ...[...row.props].map(([k, v]) => `${k}: ${v}`).sort(), row.body].join('\n'),
    },
    { entries: watch.entries, reviews, owned, links, notes },
  );
  return { record, books: b.books };
}

function readDatabase(db: NotionDatabase, owner: BookOwner | null): ParsedExport {
  const filled = db.rows.filter((r) => r.title !== '');
  const blank = db.rows.length - filled.length;
  const unsupported: ImportUnsupported[] = [];
  const skip = (reason: ImportSkipReason, count: number, raw: string | null) => unsupported.push({ reason, title: db.title, section: null, count, raw });
  if (blank > 0) {
    // 제목은 없어도 다른 칸에 적은 것이 있으면 보여 준다
    const left = db.rows.filter((r) => r.title === '').map((r) => [...[...r.props].map(([k, v]) => `${k}: ${v}`), r.body].filter(Boolean).join('\n'));
    skip('empty_rows', blank, cut(left.filter(Boolean).join('\n\n'), RAW_MAX) || null);
  }
  if (filled.length === 0) {
    if (blank === 0) skip('empty_database', 0, null);
    return { records: [], books: [], unsupported };
  }
  const kind = databaseKind(db);
  if (kind === 'book_database') return { records: [], books: booksFromDatabase(db, filled, owner), unsupported };
  if (kind !== 'media') {
    skip(kind, filled.length, cut([db.columns.join(' | '), ...filled.map((r) => [r.title, ...db.columns.slice(1).map((c) => r.props.get(c) ?? '')].join(' | '))].join('\n'), RAW_MAX));
    return { records: [], books: [], unsupported };
  }
  const refs = new Refs();
  const rows = filled.map((r) => fromRow(db, r, refs));
  return { records: rows.map((r) => r.record), books: rows.flatMap((r) => r.books), unsupported };
}

/** 여러 작품이 같은 시청 링크를 쓰면 알려 준다 (복사해 붙이다 안 고친 것일 수 있음) */
function markSharedLinks(records: ParsedRecord[]): void {
  const users = new Map<string, Set<ParsedRecord>>();
  for (const r of records) for (const l of r.links) if (l.linkType !== 'other' && isWebUrl(l.url)) users.set(l.url, (users.get(l.url) ?? new Set()).add(r));
  for (const r of records) {
    const others = new Set(r.links.flatMap((l) => [...(users.get(l.url) ?? [])]).filter((x) => x !== r).map(displayTitle));
    if (others.size > 0) r.notes.push({ level: 'info', code: 'shared_link', text: cut([...others].join(' · '), 500) });
  }
}

/** 애니를 모르는 도서는 이름이 같은 작품으로 짐작하고(확인 필요), 같은 애니의 표와 도서 DB 가 다르면 알린다 */
function linkBooks(books: ParsedBook[], records: ParsedRecord[]): void {
  for (const b of books) {
    if (!b.link) {
      const keys = bookLinkKeys(b);
      const found = records.find((r) => [...titleKeys(r)].some((k) => keys.has(k)));
      if (found) {
        b.link = { sourceRef: found.sourceRef, title: displayTitle(found), reason: 'title' };
        b.notes.push({ level: 'unresolved', code: 'link_guess', text: displayTitle(found) });
      }
    }
    if (b.origin !== 'database' || b.ownership === 'owned' || b.bookType === null) continue;
    const told = books.find((x) => x.link?.reason === 'record' && x.link.sourceRef === b.link?.sourceRef && x.bookType === b.bookType && x.ownership === 'owned');
    if (told) b.notes.push({ level: 'unresolved', code: 'owned_mismatch', text: cut(told.raw, 500) });
  }
}

export function readRecords(source: NotionExport): ParsedExport {
  const pages = source.pages.map(readPage);
  const owners = new Map(pages.flatMap((p) => [...p.databaseOwners]));
  const parts: ParsedExport[] = [...pages, ...source.databases.map((d) => readDatabase(d, owners.get(d.id) ?? null))];
  const records = parts.flatMap((p) => p.records);
  // 애니의 표에 적힌 도서가 먼저 — 같은 도서가 도서 데이터베이스에도 있으면 뒤의 것이 "중복 후보"
  const books = parts.flatMap((p) => p.books);
  // 표로 적은 기록이 먼저, 목록은 뒤 — 같은 제목이면 뒤의 것이 "중복 후보"
  const order: Record<ImportOrigin, number> = { record: 0, page: 0, database: 0, list: 1 };
  records.sort((a, b) => order[a.origin] - order[b.origin]);
  markSharedLinks(records);
  linkBooks(books, records);
  const unsupported = parts.flatMap((p) => p.unsupported);
  if (source.attachments.length > 0) {
    unsupported.push({ reason: 'attachments', title: '', section: null, count: source.attachments.length, raw: source.attachments.map((a) => { try { return decodeURIComponent(a); } catch { return a; } }).join('\n') });
  }
  return { records, books, unsupported };
}
