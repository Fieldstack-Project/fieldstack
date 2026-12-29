import type { EntryType, LinkType, OwnedType, WatchStatus, WorkKind } from '../../types/index.js';
import type { ImportEntry, ImportLink, ImportNote, ImportNoteCode, ImportOwned, ImportRun } from '../../types/import.js';
import { normalizeSearch } from '../search.js';
import { isWebUrl, parseInline, plainText } from './markdown.js';

// ── 노션에 적힌 글 → 시청 상태·소장·링크 ─────────────────────────────────
//
// 규칙 (단계 16 완료 기준):
// - 원문에 없는 날짜·회차·수량은 null(미상). 연도가 없는 날짜도 미상 — 원문은 메모로 남긴다.
// - "N회차"는 숫자로 바꾸지 않는다 (메모로). "2회차 시청"처럼 숫자가 적힌 것만 회차 수로 센다.
// - "2기까지 완주, 3기 대기" → 1·2기 완료 + 3기 후속작 대기 (항목마다 상태를 따로 둠).
// - 방영 상태("1기 방영 종료", 목차의 [ 1기 END ])는 본 것이 아니다 — 시청 상태로 쓰지 않는다.
// - 뜻을 모르겠으면 지어내지 않고 원문을 notes 에 남긴다.

const note = (level: ImportNote['level'], code: ImportNoteCode, text: string): ImportNote => ({ level, code, text: text.trim() });
const unresolved = (code: ImportNoteCode, text: string) => note('unresolved', code, text);
const info = (code: ImportNoteCode, text: string) => note('info', code, text);

// ── 글자 나누기 ─────────────────────────────────────────────────────

/** 괄호 밖에 있는 구분 글자에서만 나눈다 */
export function splitOutside(text: string, separators: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if ('([「『'.includes(ch)) depth++;
    else if (')]」』'.includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && separators.includes(ch)) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter((s) => s !== '');
}

const EMPTY = /^[-–—.·\s]*$/;

// ── 날짜 ─────────────────────────────────────────────────────────────

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

function ymd(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (y < 1900 || y > 2200 || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 날짜 하나 ('2025년 3월 7일', '2025. 03. 07', '2025-03-07', 'March 7, 2025', 뒤에 시각이 붙어도 됨) → 'YYYY-MM-DD'. 연도·날이 없으면 null */
export function parseDate(text: string): string | null {
  const s = text.trim();
  let m = /^(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/.exec(s) ?? /^(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})(?!\d)/.exec(s);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})/i.exec(s);
  if (m) {
    const month = MONTHS.findIndex((x) => x.slice(0, 3) === m![1]!.slice(0, 3).toLowerCase());
    return month < 0 ? null : ymd(Number(m[3]), month + 1, Number(m[2]));
  }
  return null;
}

/** 노션 날짜 칸 ('A → B' 범위 포함) */
export function parseDateRange(text: string): { start: string | null; end: string | null } {
  const [a, b] = text.split(/→|~/);
  return { start: parseDate(a ?? ''), end: b === undefined ? null : parseDate(b) };
}

// ── 항목 이름 (1기, OVA, 극장판 …) ──────────────────────────────────────

export interface EntryRef {
  entryType: EntryType;
  seqNumber: number | null;
  label: string;
  title: string | null;
  /** 이름 뒤 괄호의 날짜 (예: '전편(03. 02)') */
  date: string | null;
}

const ref = (entryType: EntryType, seqNumber: number | null, label: string, title: string | null = null, date: string | null = null): EntryRef => ({
  entryType,
  seqNumber,
  label,
  title: title && title.trim() !== '' ? title.trim() : null,
  date,
});

const MAX_RANGE = 30;
function range(a: string, b: string): number[] {
  const [x, y] = [Number(a), Number(b)];
  if (y < x || y - x >= MAX_RANGE) return [];
  return Array.from({ length: y - x + 1 }, (_, i) => x + i);
}

const SHORT_DATE = /^(\d{4}\s*[.년/-]\s*)?\d{1,2}\s*[.월/-]\s*\d{1,2}\s*[.일]?$/;
const NOT_A_TITLE = /^season\s*\d+$|쿨|완결|^\d+\s*화/i;
const CHAPTER = /제?\s*\d+\s*(장|부|편)$/;
const MOVIE_WORD = /^(극장\s*총집편|총집편\s*극장판|극장편집판|극장판|극장편|애니메이션\s*영화|영화|movie)\s*(.*)$/i;

/** 항목 이름 하나. prev 는 바로 앞 이름 ('전편/후편'처럼 앞을 이어받을 때). 모르는 이름이면 null */
export function parseEntryName(token: string, prev: EntryRef | null = null): EntryRef[] | null {
  const s = token.trim().replace(/^[:：\s]+|[:：\s]+$/g, '');
  if (s === '') return null;
  let m = /^(?:TVA|TV판|본편)?\s*(\d+)\s*[~∼–-]\s*(\d+)\s*기(?:\s*(?:전부|모두))?(?:\s*[:：]\s*part\s*\d+)?$/i.exec(s);
  if (m) {
    const list = range(m[1]!, m[2]!);
    return list.length > 0 ? list.map((n) => ref('season', n, `${n}기`)) : null;
  }
  m = /^(\d+)\s*기\s*까지$/.exec(s);
  if (m) {
    const list = range('1', m[1]!);
    return list.length > 0 ? list.map((n) => ref('season', n, `${n}기`)) : null;
  }
  m = /^(?:TVA|TV판|본편|제)?\s*(\d+)\s*기(?:\s*\[[^\]]*\])?\s*(?:\((.*)\))?$/i.exec(s);
  if (m) return [ref('season', Number(m[1]), `${Number(m[1])}기`, m[2] && !NOT_A_TITLE.test(m[2]) ? m[2] : null)];
  m = /^(?:season|시즌|s)\s*(\d+)$/i.exec(s);
  if (m) return [ref('season', Number(m[1]), s)];
  m = /^속편\s*\(\s*(\d+)\s*기\s*\)$/.exec(s);
  if (m) return [ref('season', Number(m[1]), `${Number(m[1])}기`)];
  if (/^(TVA|TV판|TV|본편)$/i.test(s)) return [ref('season', null, s)];
  m = /^(OVA|OAD)\s*(\d+)?(?:\s*[~-]\s*(\d+))?\s*(?:\((.*)\))?$/i.exec(s);
  if (m) {
    const word = m[1]!.toUpperCase();
    const type: EntryType = word === 'OVA' ? 'ova' : 'oad';
    if (m[2] && m[3]) return range(m[2], m[3]).map((n) => ref(type, n, `${word} ${n}`));
    return [ref(type, m[2] ? Number(m[2]) : null, m[2] ? `${word} ${Number(m[2])}` : word, m[4] ?? null)];
  }
  m = MOVIE_WORD.exec(s);
  if (m) return movieRefs(m[1]!.replace(/\s+/g, ' '), m[2]!.trim());
  m = /^(.{1,40}?)\s*[-–]\s*극장판$/.exec(s);
  if (m) return [ref('movie', null, '극장판', m[1])];
  m = /^(WEB\s*외전|외전|스페셜|특별[편펀]|쇼트\s*무비|단편|번외편)\s*(?:[:：]\s*(.*)|\((.*)\))?$/i.exec(s);
  if (m) return [ref('special', null, m[1]!, m[2] ?? m[3] ?? null)];
  m = /^(?:part|파트)\s*(\d+)$/i.exec(s) ?? /^(\d+)\s*쿨$/.exec(s);
  if (m) return [ref('part', Number(m[1]), s)];
  if (/^(속편|후속작?)$/.test(s)) return [ref('other', null, s)];
  m = /^(전편|후편)\s*(?:\((.*)\))?$/.exec(s);
  if (m && prev?.entryType === 'movie') return movieRefs(prev.label.replace(/\s*(전편|후편)$/, ''), s);
  // '극장판 무한편 제 2장, 제 3장' — 앞의 부제를 이어받는다
  if (/^제?\s*\d+\s*(장|부|편)$/.test(s) && prev?.entryType === 'movie' && prev.title && CHAPTER.test(prev.title)) {
    return [ref('movie', null, prev.label, prev.title.replace(CHAPTER, s))];
  }
  return null;
}

function movieRefs(given: string, rest: string): EntryRef[] {
  const word = /^(movie|애니메이션 영화)$/i.test(given) ? '영화' : given;
  if (rest === '') return [ref('movie', null, word)];
  let m = /^(\d+)(?:\s*[~-]\s*(\d+))?\s*(?:부|편|기)?$/.exec(rest);
  if (m) {
    const list = m[2] ? range(m[1]!, m[2]) : [Number(m[1])];
    if (list.length > 0) return list.map((n) => ref('movie', n, `${word} ${n}`));
  }
  m = /^(전편|후편)\s*(?:\((.*)\))?$/.exec(rest);
  if (m) return [ref('movie', null, `${word} ${m[1]}`, null, m[2] ?? null)];
  m = /^\((.*)\)$/.exec(rest);
  if (m) {
    const parts = m[1]!.split(',').map((x) => x.trim());
    if (parts.length > 1 && parts.every((x) => /^(전편|후편)$/.test(x))) return parts.map((x) => ref('movie', null, `${word} ${x}`));
    return SHORT_DATE.test(m[1]!.trim()) ? [ref('movie', null, word, null, m[1]!.trim())] : [ref('movie', null, word, m[1])];
  }
  return [ref('movie', null, word, rest.replace(/^[:：-]\s*/, ''))];
}

/** '1 ~ 2기, OAD1~2' 같은 이름 여러 개. 모르는 조각은 unknown 으로 */
export function parseEntryNames(text: string): { refs: EntryRef[]; unknown: string[] } {
  const refs: EntryRef[] = [];
  const unknown: string[] = [];
  for (const part of splitOutside(text, ',/+&·')) {
    const found = parseEntryName(part, refs[refs.length - 1] ?? null);
    if (found) refs.push(...found);
    else unknown.push(part);
  }
  return { refs, unknown };
}

/** 같은 항목인가 — 종류·번호·이름이 같고, 부제는 한쪽이 비어 있으면 같은 것으로 본다 */
export function sameEntry(a: EntryRef, b: EntryRef): boolean {
  if (a.entryType !== b.entryType || a.seqNumber !== b.seqNumber) return false;
  if (a.entryType !== 'season' && normalizeSearch(a.label) !== normalizeSearch(b.label)) return false;
  return !a.title || !b.title || normalizeSearch(a.title) === normalizeSearch(b.title);
}

export function entryKey(e: Pick<EntryRef, 'entryType' | 'seqNumber' | 'label' | 'title'>): string {
  if (e.entryType === 'season' && e.seqNumber != null) return `season:${e.seqNumber}`;
  return `${e.entryType}:${e.seqNumber ?? ''}:${normalizeSearch(e.label)}${e.title ? `:${normalizeSearch(e.title)}` : ''}`;
}

// ── 시청 상태 글 ──────────────────────────────────────────────────────

type Verdict = 'completed' | 'watching' | 'on_hold' | 'stopped' | 'planned' | 'waiting' | 'partial' | 'excluded' | 'unavailable' | 'broadcast';

/** 앞에 있는 것이 먼저. 방영 상태는 맨 뒤 (본 것이 아님) */
const VERDICTS: [Verdict, RegExp][] = [
  ['excluded', /시청\s*제외|시청\s*X(?![a-z])|시청\s*안\s*함/i],
  ['unavailable', /(판권\s*만료[^/]*)?시청\s*불가/],
  ['watching', /(?:시청|정주행|감상|보는|진행)\s*중(?!단)|^watching|in progress/i],
  ['stopped', /(?:[가-힣]*\s*시청\s*후\s*)?중단|하차|그만\s*봄|dropped/i],
  ['on_hold', /(?<!작성\s*)보류|on\s*hold|paused/i],
  ['planned', /(?:시청|정주행|감상|볼)\s*(?:예정|대기)|볼\s*것|안\s*[봄본]|시작\s*전|^예정$|to\s*watch|not started/i],
  ['completed', /(?:시청|정주행|감상|관람)\s*[을를]?\s*(?:완료|끝|마침)|(?:시청|정주행|감상|관람)\s*함$|\d+\s*회차\s*(?:시청|감상|관람)|완주|다\s*봄|봤음$|전부\s*시청|정주행\s*-?\s*완|^완료$|^done$|^completed|^watched|^finished/i],
  ['waiting', /대기|\bwait/i],
  ['partial', /(?:일부|부분)[^/]*?(?:시청|봤|봄)/],
  ['broadcast', /방영|방송|상영|개봉|제작|완결|공개|판권/],
];

const RANGE_TOKEN = /((?:\d+\s*(?:[~∼–-]\s*\d+)?\s*,\s*)*\d+\s*(?:[~∼–-]\s*\d+)?)\s*화(?!\s*완결)/g;
const PLACEHOLDER = /⟦(\d+)⟧/g;

interface Statement {
  refs: EntryRef[];
  /** 이름 없이 적은 것 — 정해지지 않은 항목(대개 1기) */
  all: boolean;
  verdict: Verdict | null;
  raw: string;
  episodes: Set<number> | null;
  /** '12화 정주행 완료'처럼 처음부터 그 화까지 */
  upTo: number | null;
  skipped: boolean;
  unknownEpisode: boolean;
  repeat: number | null;
  repeatUnknown: boolean;
  versions: string | null;
}

function statement(raw: string, refs: EntryRef[], verdict: Verdict | null, extra: Partial<Statement> = {}): Statement {
  const repeat = /(?<!\d)(\d{1,2})\s*회차/.exec(raw);
  return {
    refs,
    all: false,
    verdict,
    raw: raw.trim(),
    episodes: null,
    upTo: null,
    skipped: /스킵|skip/i.test(raw),
    unknownEpisode: /[?？]\s*화/.test(raw),
    repeat: repeat ? Number(repeat[1]) : null,
    repeatUnknown: /(?:^|[^A-Za-z])N\s*회차|여러\s*번|반복\s*(?:재생|시청)/i.test(raw),
    versions: null,
    ...extra,
  };
}

function classify(text: string): { verdict: Verdict; index: number } | null {
  for (const [verdict, re] of VERDICTS) {
    const m = re.exec(text);
    if (m) return { verdict, index: m.index };
  }
  return null;
}

function episodesOf(token: string): Set<number> {
  const out = new Set<number>();
  for (const part of token.split(',')) {
    const [a, b] = part.split(/[~∼–-]/).map((x) => Number(x.trim()));
    if (!a) continue;
    for (let n = a; n <= Math.min(b ?? a, a + 2000); n++) out.add(n);
  }
  return out;
}

/** 시청 여부를 말하는 글인가 (방영 소식·다른 메모와 가름) */
export function mentionsWatching(text: string): boolean {
  const found = classify(plainText(text));
  return found !== null && found.verdict !== 'broadcast' && found.verdict !== 'waiting';
}

export interface WatchContext {
  kind: WorkKind;
  /** 방영이 끝난 항목 (목차의 [ 1기 END ] 등 — 본 것이 아니라 "있는 것") */
  aired: EntryRef[];
  /** 나올 예정인 항목 (목차의 [ 2기 WAIT ] 등) */
  upcoming: { ref: EntryRef; raw: string }[];
  /** 글에 시청 상태가 없을 때 쓸 상태 (목록 제목이 '시청 예정'처럼 말해 줄 때) */
  fallback?: WatchStatus | null;
}

const VERSION = /^(.{1,30}?)\s*(?:::|：：)\s*([OX○×△])(?![A-Za-z])(.*)$/i;
const LABELLED = /^(.{1,40}?)\s*(?:::|：：)\s*(.*)$/;

/** 시청 상태 글 → 문장들 */
function readStatements(text: string, kind: WorkKind, notes: ImportNote[]): Statement[] {
  const out: Statement[] = [];
  for (const rawLine of plainText(text).split('\n')) {
    const line = rawLine.trim();
    if (EMPTY.test(line)) continue;
    if (/^\[.*\]$/.test(line)) {
      notes.push(info('unread', line));
      continue;
    }
    // '자막 :: O / 더빙 :: X' — 버전마다 봤는지
    const parts = splitOutside(line.split(' | ')[0]!, '/');
    const versions = parts.map((p) => VERSION.exec(p));
    if (versions.every((v) => v !== null)) {
      const marks = versions.map((v) => v![2]!.toUpperCase());
      const seen = marks.some((x) => x === 'O' || x === '○');
      const unsure = !seen && marks.includes('△');
      out.push(statement(line, [], seen || unsure ? 'completed' : 'planned', { versions: line }));
      if (unsure) notes.push(unresolved('version_unknown', line));
      continue;
    }
    // '1기 :: 시청 완료' — 한 줄에 '/' 로 여러 개를 적기도 한다
    const units = parts.length > 1 && parts.every((x) => LABELLED.test(x)) ? parts : [line];
    if (LABELLED.test(units[0]!)) {
      for (const unit of units) {
        const [, name, state] = LABELLED.exec(unit)!;
        const names = parseEntryNames(name!);
        const refs = names.refs.length > 0 ? names.refs : [ref('other', null, name!.trim())];
        out.push(statement(unit, refs, classify(state!)?.verdict ?? null, episodeInfo(protect(state!), state!)));
      }
      continue;
    }
    // 영화의 '03. 02 시사회' — 본 날을 적은 줄
    if (kind === 'movie' && /^(\d{4}\s*[.년/-]\s*)?\d{1,2}\s*[.월]\s*\d{1,2}(?!\d)/.test(line) && !/대개봉|개봉\s*예정/.test(line)) {
      const d = parseDate(line);
      out.push(statement(line, [{ ...ref('movie', null, '영화'), date: d ?? line }], 'completed', { versions: line, repeat: null }));
      continue;
    }
    out.push(...readClauses(line, notes));
  }
  return out;
}

interface Protected {
  text: string;
  tokens: string[];
}
function protect(text: string): Protected {
  const tokens: string[] = [];
  return { text: text.replace(RANGE_TOKEN, (_, t: string) => `⟦${tokens.push(t) - 1}⟧`), tokens };
}

/** 문장 안의 화수 ('1 ~ 3, 7~9화') */
function episodeInfo(p: Protected, piece: string): Partial<Statement> {
  if (/스킵|skip/i.test(piece)) return {};
  // 화수가 괄호 안에만 있으면 전체 화수 설명이지 본 화수가 아니다
  const outside = p.text.replace(/\([^)]*\)/g, '');
  const used = [...outside.matchAll(PLACEHOLDER)].map((m) => p.tokens[Number(m[1])]!);
  if (used.length === 0) return {};
  const single = used.length === 1 && /^\d+$/.test(used[0]!.trim());
  if (single && /정주행/.test(piece)) return { upTo: Number(used[0]) };
  return { episodes: new Set(used.flatMap((t) => [...episodesOf(t)])) };
}

function readClauses(line: string, notes: ImportNote[]): Statement[] {
  const out: Statement[] = [];
  const p = protect(line);
  const restore = (s: string) => s.replace(PLACEHOLDER, (_, n: string) => `${p.tokens[Number(n)]!}화`);
  let pending: { refs: EntryRef[]; text: string[] } = { refs: [], text: [] };
  for (const slash of splitOutside(p.text, '/')) {
    if (EMPTY.test(slash)) continue;
    if (/모든\s*(작품|시리즈)|전\s*시리즈/.test(slash) && classify(slash)?.verdict === 'completed') {
      const raw = restore(slash);
      out.push(statement(raw, [], 'completed', { all: true }));
      if (/제외/.test(slash)) notes.push(unresolved('except', raw));
      continue;
    }
    for (const piece of splitOutside(slash, ',')) {
      const raw = restore(piece);
      const found = classify(piece);
      if (!found) {
        const names = parseEntryNames(piece.replace(PLACEHOLDER, ' ').trim());
        if (names.refs.length > 0 && names.unknown.length === 0) {
          pending.refs.push(...names.refs);
          pending.text.push(raw);
          // '1기 2, 5~7화 / 극장판 시청 완료' — 화수가 붙은 이름은 뒤의 상태를 따로 받는다
          const eps = episodeInfo({ text: piece, tokens: p.tokens }, piece);
          if (eps.episodes) {
            out.push(statement(raw, names.refs, null, eps));
            pending = { refs: pending.refs.filter((r) => !names.refs.includes(r)), text: [] };
          }
        } else {
          const name = foreignName(piece);
          if (name) {
            pending.refs.push(name);
            pending.text.push(raw);
          } else notes.push(unresolved('unread', raw));
        }
        continue;
      }
      const before = piece
        .slice(0, found.index)
        .replace(PLACEHOLDER, ' ')
        .replace(/\d{4}\s*년|\d{1,2}\s*월|\d{1,2}\s*일(?![가-힣])|[?？]\s*화/g, ' ')
        .trim();
      const prev = pending.refs[pending.refs.length - 1] ?? null;
      const names = { refs: [] as EntryRef[], unknown: [] as string[] };
      const direct = before === '' ? null : parseEntryName(before, prev);
      if (direct) names.refs = direct;
      else if (before !== '') Object.assign(names, parseEntryNames(before));
      if (names.refs.length === 0 && names.unknown.length === 1 && found.verdict !== 'broadcast') {
        const name = foreignName(names.unknown[0]!);
        if (name) {
          names.refs = [name];
          names.unknown = [];
        }
      }
      // '후속작이 나오면 시청 예정' — 지금 있는 항목이 아니라 속편 이야기
      if (found.verdict === 'planned' && names.refs.length === 0 && /^(후속작?|속편)/.test(before)) {
        out.push(statement(raw, [], 'waiting'));
        pending = { refs: [], text: [] };
        continue;
      }
      if (names.unknown.length > 0 && found.verdict !== 'broadcast' && !/스킵|skip/i.test(before)) notes.push(unresolved('unread', raw));
      const st = statement([...pending.text, raw].join(', '), [...pending.refs, ...names.refs], found.verdict, episodeInfo({ text: piece, tokens: p.tokens }, piece));
      // 방영 상태인데 이름을 못 읽었으면 다른 항목으로 잘못 붙이지 않는다
      if (!(found.verdict === 'broadcast' && names.unknown.length > 0 && st.refs.length === 0)) out.push(st);
      // 같은 상태를 받을 '화수만 적은' 앞 문장
      for (const s of out) if (s.verdict === null) s.verdict = found.verdict;
      pending = { refs: [], text: [] };
    }
  }
  if (pending.refs.length > 0) out.push(statement(pending.text.join(', '), pending.refs, null));
  return out;
}

/** 한글 없이 적은 이름('Another Story')은 모르는 낱말이 아니라 작품·부제 이름으로 본다 */
function foreignName(text: string): EntryRef | null {
  const s = text.trim();
  return s.length <= 60 && !/[가-힣⟦⟧]/.test(s) && /\p{L}{2}/u.test(s) ? ref('other', null, s) : null;
}

const UPCOMING = /제작|예정|결정/;
const AIRED = /종료|완결/;

interface Draft {
  ref: EntryRef;
  total: number | null;
  status: WatchStatus | null;
  memo: string[];
  runs: ImportRun[];
}

/** 시청 상태 글 → 항목들. 읽지 못한 글은 notes 에 원문으로 */
export function interpretWatch(text: string, ctx: WatchContext): { entries: ImportEntry[]; notes: ImportNote[] } {
  const notes: ImportNote[] = [];
  const statements = readStatements(text, ctx.kind, notes);
  const drafts: Draft[] = [];
  const aired: EntryRef[] = [...ctx.aired];
  const upcoming = [...ctx.upcoming];
  const excluded: EntryRef[] = [];
  const known = (list: EntryRef[], r: EntryRef) => list.some((x) => sameEntry(x, r));
  const draft = (r: EntryRef): Draft => {
    const found = drafts.find((d) => entryKey(d.ref) === entryKey(r));
    if (found) return found;
    const d: Draft = { ref: r, total: null, status: null, memo: [], runs: [] };
    drafts.push(d);
    return d;
  };

  // 1) 방영 상태: 있는 항목·나올 항목·전체 화수만 얻는다
  let total: number | null = null;
  const watch: Statement[] = [];
  for (const st of statements) {
    if (st.verdict !== 'broadcast') {
      watch.push(st);
      continue;
    }
    if (AIRED.test(st.raw)) {
      for (const r of st.refs) if (!known(aired, r)) aired.push(r);
      const t = /\(\s*(\d+)\s*화(?:\s*완결)?\s*\)/.exec(st.raw);
      if (t && st.refs.length <= 1) total = Number(t[1]);
    } else if (UPCOMING.test(st.raw)) {
      for (const r of st.refs) if (!upcoming.some((u) => sameEntry(u.ref, r))) upcoming.push({ ref: r, raw: st.raw });
    }
  }
  const base: EntryRef = ctx.kind === 'movie' ? ref('movie', null, '영화') : ref('season', 1, '1기');
  const named = watch.flatMap((s) => s.refs);
  const rest = aired.filter((a) => !known(named, a));
  /** 이름 없이 적은 문장이 가리키는 항목 */
  const defaults = ctx.kind === 'movie' ? [base] : rest.length > 0 ? rest : aired.length > 0 && named.length === 0 ? aired : [base];

  // 2) 시청 문장
  for (const st of watch) {
    const targets = st.all ? (aired.length > 0 ? aired : [base]) : st.refs.length > 0 ? st.refs : defaults;
    if (st.verdict === 'excluded') {
      excluded.push(...st.refs);
      notes.push(info('not_watched', st.raw));
      continue;
    }
    if (st.verdict === 'waiting') {
      for (const r of st.refs.length > 0 ? st.refs : [ref('other', null, '속편')]) upcoming.push({ ref: r, raw: st.raw });
      continue;
    }
    if (st.verdict === null || st.verdict === 'unavailable') {
      if (st.refs.length === 0) notes.push(unresolved('unread', st.raw));
      for (const r of st.refs) {
        draft(r).memo.push(st.raw);
        notes.push(unresolved('status_unknown', st.raw));
      }
      continue;
    }
    if (!st.all && st.refs.length === 0 && targets.length > 1) notes.push(unresolved('assumed_all', st.raw));
    if (st.repeatUnknown) notes.push(info('repeat_unknown', st.raw));
    for (const r of targets) applyStatement(draft(r), st, targets.length === 1 && aired.length <= 1 ? total : null, r.date, notes);
  }

  // 3) 시청 문장이 하나도 없으면 있는 항목을 '상태 미상'으로 (지어내지 않음)
  if (drafts.length === 0 && excluded.length === 0) {
    const list = aired.length > 0 ? aired : upcoming.length > 0 ? [] : [base];
    for (const r of list) {
      const d = draft(r);
      if (list.length === 1) d.total = total;
      if (ctx.fallback) d.status = ctx.fallback;
      else if (!EMPTY.test(plainText(text))) d.memo.push(plainText(text)); // 가져온 뒤에도 왜 미상인지 보이게
      if (ctx.fallback === 'completed' || ctx.fallback === 'watching') {
        d.runs.push({ status: ctx.fallback, startedOn: null, finishedOn: null, startEpisode: null, lastEpisode: null, memo: null });
      }
    }
    if (list.length > 0 && !ctx.fallback) notes.push(unresolved('status_unknown', plainText(text) || '-'));
  } else {
    const missing = aired.filter((a) => !drafts.some((d) => sameEntry(d.ref, a)) && !known(excluded, a));
    if (missing.length > 0) notes.push(info('toc_only', missing.map((m) => (m.title ? `${m.label} (${m.title})` : m.label)).join(', ')));
  }

  // 4) 나올 항목 → 후속작 대기 (앞선 것이 없는 새 작품의 1기는 예정)
  for (const u of upcoming) {
    const seen = drafts.find((d) => sameEntry(d.ref, u.ref));
    if (seen?.status) continue;
    const d = seen ?? draft(u.ref);
    const first = u.ref.entryType === 'season' && (u.ref.seqNumber ?? 1) <= 1 && aired.length === 0;
    d.status = first || (ctx.kind === 'movie' && drafts.length === 1) ? 'planned' : 'waiting_sequel';
    d.memo.push(u.raw);
  }

  return {
    entries: drafts.map((d) => ({
      key: entryKey(d.ref),
      entryType: d.ref.entryType,
      seqNumber: d.ref.seqNumber,
      label: d.ref.label,
      title: d.ref.title,
      totalEpisodes: d.total,
      status: d.status ?? 'planned',
      uncertain: d.status === null,
      memo: d.memo.length > 0 ? `Notion: ${[...new Set(d.memo)].join('\n')}` : null,
      runs: d.runs,
    })),
    notes: dedupeNotes(notes),
  };
}

function applyStatement(d: Draft, st: Statement, total: number | null, date: string | null, notes: ImportNote[]): void {
  if (total != null) d.total = total;
  const memo: string[] = [];
  if (st.versions) memo.push(st.versions);
  else if (st.repeatUnknown || st.skipped || st.unknownEpisode || /\(/.test(st.raw) || st.verdict === 'partial') memo.push(st.raw);
  let last: number | null = null;
  let start: number | null = null;
  let verdict = st.verdict;

  if (st.episodes && st.episodes.size > 0) {
    last = Math.max(...st.episodes);
    const contiguous = st.episodes.size === last;
    // '25~30화 시청' → 25화부터. 한 화만 적었거나('7화 시청') 중간이 비면 어디부터 봤는지 모르므로 비워 둔다
    const first = Math.min(...st.episodes);
    if (first > 1 && st.episodes.size > 1 && st.episodes.size === last - first + 1) start = first;
    if (verdict === 'completed') {
      if (d.total != null && last >= d.total) {
        if (!contiguous) {
          notes.push(unresolved('gaps', st.raw));
          memo.push(st.raw);
        }
      } else {
        // 끝까지 봤는지 알 수 없음 — 본 화수만 남긴다
        verdict = 'partial';
        memo.push(st.raw);
      }
    } else memo.push(st.raw);
  } else if (st.upTo != null) {
    last = st.upTo;
    if (verdict === 'completed' && d.total != null && last < d.total) verdict = 'partial';
  } else if (verdict === 'completed' && !st.skipped && !st.unknownEpisode) last = d.total;
  if (st.unknownEpisode && verdict === 'completed') verdict = 'partial';
  if (st.skipped) notes.push(info('skipped_parts', st.raw));

  let finishedOn: string | null = null;
  if (date) {
    finishedOn = parseDate(date);
    if (!finishedOn) {
      notes.push(unresolved('date_no_year', date === st.raw ? st.raw : `${d.ref.label} (${date})`));
      if (!st.versions) memo.push(`(${date})`);
    }
  }

  const run = (status: ImportRun['status'], withMemo: boolean): ImportRun => ({
    status,
    startedOn: null,
    finishedOn: status === 'completed' ? finishedOn : null,
    startEpisode: start,
    lastEpisode: last,
    memo: withMemo && memo.length > 0 ? [...new Set(memo)].join('\n') : null,
  });
  const finished = (n: number) => Array.from({ length: Math.max(0, n) }, (): ImportRun => ({ status: 'completed', startedOn: null, finishedOn: null, startEpisode: null, lastEpisode: d.total, memo: null }));
  // 숫자로 적힌 회차만 센다 ('2회차 시청' = 두 번). 'N회차'는 위에서 메모로만
  const times = Math.max(1, Math.min(st.repeat ?? 1, 50));

  switch (verdict) {
    case 'completed':
      d.status = 'completed';
      d.runs.push(...finished(times - 1), run('completed', true));
      break;
    case 'watching':
      d.status = 'watching';
      d.runs.push(...finished(times - 1), run('watching', true));
      break;
    case 'stopped':
    case 'on_hold':
      d.status = 'on_hold';
      if (last != null || verdict === 'stopped') d.runs.push(run(verdict === 'stopped' ? 'stopped' : 'on_hold', true));
      else d.memo.push(st.raw);
      break;
    case 'partial':
      // 본 것은 맞지만 이어 보는 중인지 모름 → 보류로 두고 확인하게 한다
      notes.push(unresolved('partial', st.raw));
      d.status = 'on_hold';
      d.runs.push(run('on_hold', true));
      break;
    case 'planned':
      d.status = 'planned';
      if (st.raw.length > 8) d.memo.push(st.raw);
      break;
    default:
      break;
  }
}

export function dedupeNotes(notes: ImportNote[]): ImportNote[] {
  const seen = new Set<string>();
  return notes.filter((n) => {
    const k = `${n.code}|${n.text}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ── 소장 ──────────────────────────────────────────────────────────────

/** '✅│(도서) 소설 보유 / 만화 1~2권 보유' → 소장. 0권·0화는 만들지 않는다 */
export function interpretOwned(base: OwnedType, text: string): { items: ImportOwned[]; notes: ImportNote[] } {
  const items: ImportOwned[] = [];
  const notes: ImportNote[] = [];
  let mark: string | null = null;
  let unclear = false;
  for (const rawLine of plainText(text).split('\n')) {
    const m = /^\s*(✅|❌|🏷️?)?\s*[│|]?\s*(.*)$/u.exec(rawLine)!;
    if (m[1]) mark = m[1];
    let line = m[2]!.replace(/^[\s\u3000│]+/, '').trim();
    if (EMPTY.test(line)) continue;
    if (/^\[.*\]$/.test(line)) {
      notes.push(info('unread', line));
      continue;
    }
    let itemType = base;
    const kind = /^\((도서|책|book|e-?book|전자책|web)\)\s*/i.exec(line);
    if (kind) {
      line = line.slice(kind[0].length);
      if (/e-?book|전자책/i.test(kind[1]!)) itemType = 'ebook';
      else if (/web/i.test(kind[1]!)) itemType = 'other';
    }
    for (const seg of splitOutside(line, '/')) {
      if (EMPTY.test(seg) || /^\d+$/.test(seg)) continue;
      const add = (label: string | null, quantity: number | null, owned = true, store: string | null = null, memo: string | null = null) => {
        const season = label ? /^(\d+)\s*기(?![가-힣])/.exec(label) : null;
        items.push({ itemType, entryKey: season ? `season:${Number(season[1])}` : null, label, quantity, owned, store, memo });
      };
      const counted = /중\s*(\d+)\s*(화|권|개)/.exec(seg);
      if (counted) {
        if (Number(counted[1]) > 0) add(seg.replace(/^[^:]*?총/, '총'), Number(counted[1]));
        continue;
      }
      const version = VERSION.exec(seg);
      if (version) {
        const store = /\[\s*([^\]]+?)\s*\]/.exec(version[3]!);
        if (/[O○]/i.test(version[2]!)) add(version[1]!, null, true, store?.[1] ?? null);
        else if (version[2] === '△') notes.push(unresolved('owned_unclear', seg));
        continue;
      }
      if (/예정/.test(seg)) {
        add(null, null, false, null, seg);
        if (mark === '✅') {
          notes.push(unresolved('owned_unclear', rawLine));
          unclear = true;
        }
        continue;
      }
      if (/(보유|구매|소장|구입)/.test(seg) && !/없|않|안\s|못/.test(seg)) {
        const r = /(\d+)\s*[~∼–-]\s*(\d+)\s*(권|화|개)/.exec(seg);
        const one = /(\d+)\s*(권|화|개)/.exec(seg);
        const quantity = r ? Number(r[2]) - Number(r[1]) + 1 : one ? Number(one[1]) : null;
        add(seg.replace(/\s*(보유|구매|소장|구입)\s*(중|완료)?\s*$/, '').trim() || null, quantity !== null && quantity > 0 ? quantity : null);
        if (mark === '❌') notes.push(unresolved('owned_unclear', rawLine));
        continue;
      }
      if (mark === '✅') {
        notes.push(unresolved('owned_unclear', rawLine));
        unclear = true;
      } else notes.push(info('unread', seg));
    }
  }
  if (mark === '✅' && items.length === 0 && !unclear) notes.push(unresolved('owned_unclear', plainText(text)));
  return { items, notes: dedupeNotes(notes) };
}

// ── 링크 ──────────────────────────────────────────────────────────────

function cleanUrl(url: string): string | null {
  if (!isWebUrl(url) || url.length > 2000) return null;
  try {
    const u = new URL(url);
    // 'https://…/title/미정' 처럼 아직 정하지 않은 자리
    return /\/미정\/?$/.test(decodeURIComponent(u.pathname)) ? null : u.toString();
  } catch {
    return null;
  }
}

const cleanLabel = (s: string): string => s.replace(/[▶►]/g, '').replace(/\s+/g, ' ').trim();

export function interpretLinks(linkType: LinkType, text: string): { links: ImportLink[]; notes: ImportNote[] } {
  const links: ImportLink[] = [];
  const notes: ImportNote[] = [];
  const add = (l: ImportLink) => {
    if (!links.some((x) => x.url === l.url && x.label === l.label && x.version === l.version)) links.push(l);
  };
  let name: string | null = null;
  // 굵게 표시가 줄을 넘어가므로 먼저 뺀다
  for (const line of text.replace(/\*\*/g, '').split('\n')) {
    const cut = linkType === 'ott' ? line.indexOf('│') : -1;
    if (cut >= 0) name = cleanLabel(plainText(line.slice(0, cut)).replace(/\[[^\]]*\]/g, '').replace(/\([^)]*\)/g, '')) || name;
    const parts = parseInline(cut >= 0 ? line.slice(cut + 1) : line);
    let context = '';
    parts.forEach((p, i) => {
      if (p.url === null) {
        const word = p.text.replace(/[()[\]/·|]/g, ' ').replace(/\s+/g, ' ').trim();
        if (word) context = word;
        return;
      }
      const label = cleanLabel(p.text);
      const url = cleanUrl(p.url);
      if (!url) {
        if (isWebUrl(p.url)) notes.push(unresolved('bad_url', `${name ?? ''} ${label}`.trim() || p.url));
        return;
      }
      if (linkType === 'ott') {
        // '[▶](주소) - 외전' — 뒤에 적은 이름
        const after = /^\s*-\s*([^/[\]]+)/.exec(parts[i + 1]?.url === null ? parts[i + 1]!.text : '');
        add({ linkType, label: name, version: label || (after ? after[1]!.trim() : '') || null, url });
      } else if (linkType === 'wiki') {
        const sub = /^\/\s*(.+)$/.exec(label);
        if (!sub) name = label.replace(/\[[^\]]*\]/g, '').trim() || label;
        add({ linkType, label: name, version: sub ? sub[1]!.trim() : null, url });
      } else {
        const short = /^(\d+권|e-?book.*)$/i.test(label);
        if (!short) context = label.replace(/[[\]]/g, '').trim();
        add({ linkType: /공식|official/i.test(label) ? 'official' : linkType, label: (short && context ? `${context} ${label}` : label).slice(0, 100) || null, version: null, url });
      }
    });
  }
  return { links, notes: dedupeNotes(notes) };
}
