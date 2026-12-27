import { createHash } from 'node:crypto';
import path from 'node:path';

import { parse as parseCsv } from 'csv-parse/sync';

import { ZipError, readZip, type ZipBudget, type ZipEntry } from './zip.js';

// ── 노션 내보내기 ZIP → 페이지·데이터베이스 ─────────────────────────────
//
// 지원 형식: "Markdown & CSV" ZIP. HTML·PDF 내보내기는 받지 않는다(HTML_EXPORT / NO_NOTION_FILES).
// - 페이지: '<제목> <32자리 ID>.md', 하위 페이지·첨부는 '<제목>/' (예전 내보내기는 '<제목> <ID>/') 폴더 안.
// - 데이터베이스: '<이름> <ID>.csv'(지금 보기)·'<이름> <ID>_all.csv'(모든 행·칸) + '<이름>/' 폴더의 행 페이지.
// - 큰 내보내기는 바깥 ZIP 안에 'ExportBlock-….zip' 조각이 들어 있다 → 맨 위에 있는 조각만 한 번 더 연다.

export type NotionExportErrorCode = 'HTML_EXPORT' | 'NO_NOTION_FILES' | 'BAD_CSV';

export class NotionExportError extends Error {
  constructor(
    public readonly code: NotionExportErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'NotionExportError';
  }
}

export interface NotionPage {
  /** 노션 페이지 ID (32자리 16진수). 파일 이름에 없으면 경로로 만든 값 */
  id: string;
  title: string;
  /** 제목 줄을 뺀 본문 */
  body: string;
  path: string;
}

export interface NotionRow {
  title: string;
  /** 칸 이름 → 값 (제목 칸 뺌, 빈 값 뺌) */
  props: Map<string, string>;
  /** 행 페이지 본문 (속성 줄을 뺌) */
  body: string;
  pageId: string | null;
}

export interface NotionDatabase {
  id: string;
  title: string;
  columns: string[];
  rows: NotionRow[];
  path: string;
}

export interface NotionExport {
  /** 데이터베이스 행이 아닌 페이지 */
  pages: NotionPage[];
  databases: NotionDatabase[];
  /** 글이 아닌 파일 이름 */
  attachments: string[];
}

/** 글 파일을 모두 풀었을 때의 한도 */
const MAX_TEXT_BYTES = 100 * 1024 * 1024;
const PART = /^ExportBlock-[^/]*\.zip$/i;
const ID_SUFFIX = /\s([0-9a-f]{32})$/i;
const UNTITLED = /^(제목 없음|untitled)$/i;

function splitName(filePath: string): { name: string; id: string } {
  const base = path.posix.basename(filePath).replace(/_all\.csv$|\.(csv|md)$/i, '');
  const m = ID_SUFFIX.exec(base);
  if (m) return { name: base.slice(0, m.index).trim(), id: m[1]!.toLowerCase() };
  return { name: base.trim(), id: `path-${createHash('sha256').update(filePath.replace(/_all\.csv$|\.(csv|md)$/i, '')).digest('hex').slice(0, 24)}` };
}

function decode(buf: Buffer): string {
  return buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function toPage(entry: ZipEntry, budget: ZipBudget): NotionPage {
  const { name, id } = splitName(entry.path);
  const text = decode(entry.read(budget));
  const m = /^\s*#\s+(.*)(?:\n|$)/.exec(text);
  return { id, title: m ? m[1]!.trim() : name, body: m ? text.slice(m[0].length) : text, path: entry.path };
}

/** 행 페이지 맨 앞의 '칸: 값' 줄들과 본문을 나눈다 */
function splitProps(body: string, columns: Set<string>): { props: Map<string, string>; body: string } {
  const lines = body.split('\n');
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === '') i++;
  const props = new Map<string, string>();
  let last: string | null = null;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') break;
    const key = [...columns].find((c) => line.startsWith(`${c}: `) || line.trimEnd() === `${c}:`);
    if (key) {
      props.set(key, line.slice(key.length + 1).trim());
      last = key;
    } else if (last) props.set(last, `${props.get(last)}\n${line}`);
    else break;
  }
  return { props, body: lines.slice(i).join('\n').trim() };
}

function toDatabase(csv: ZipEntry, rowPages: NotionPage[], budget: ZipBudget): NotionDatabase {
  const { name, id } = splitName(csv.path);
  let table: string[][];
  try {
    table = parseCsv(decode(csv.read(budget)), { relax_column_count: true, skip_empty_lines: true }) as string[][];
  } catch (err) {
    if (err instanceof ZipError) throw err;
    throw new NotionExportError('BAD_CSV', `CSV 를 읽지 못했습니다: ${name}`);
  }
  const header = (table[0] ?? []).map((c) => c.trim());
  // '_all.csv' 는 제목 칸이 맨 앞. 보기 CSV 는 순서가 다를 수 있어 행 페이지 제목과 가장 많이 맞는 칸을 고른다
  const titles = new Set(rowPages.map((p) => p.title));
  let titleCol = 0;
  let best = -1;
  header.forEach((_, c) => {
    const hits = table.slice(1).filter((r) => titles.has((r[c] ?? '').trim())).length;
    if (hits > best) [titleCol, best] = [c, hits];
  });
  const columns = header.filter((_, c) => c !== titleCol);
  const pages = rowPages.map((p) => ({ page: p, used: false, ...splitProps(p.body, new Set(columns)) }));
  const rows: NotionRow[] = table.slice(1).map((r) => {
    const title = (r[titleCol] ?? '').trim();
    const props = new Map<string, string>();
    header.forEach((h, c) => {
      const v = (r[c] ?? '').trim();
      if (c !== titleCol && v !== '') props.set(h, v);
    });
    // 같은 제목의 행이 여럿이면 값이 가장 많이 맞는 페이지
    const score = (x: (typeof pages)[number]) => [...props].filter(([k, v]) => x.props.get(k) === v).length;
    const found = pages
      .filter((x) => !x.used && (x.page.title === title || (title === '' && UNTITLED.test(x.page.title))))
      .sort((a, b) => score(b) - score(a))[0];
    if (found) found.used = true;
    return { title, props, body: found?.body ?? '', pageId: found?.page.id ?? null };
  });
  // CSV 에 없는 행 페이지도 빠뜨리지 않는다
  for (const x of pages) if (!x.used) rows.push({ title: UNTITLED.test(x.page.title) ? '' : x.page.title, props: x.props, body: x.body, pageId: x.page.id });
  return { id, title: name, columns: [header[titleCol] ?? '', ...columns], rows, path: csv.path };
}

export function readNotionExport(zip: Buffer): NotionExport {
  const budget: ZipBudget = { left: MAX_TEXT_BYTES };
  let entries = readZip(zip);
  const parts = entries.filter((e) => PART.test(e.path));
  if (parts.length > 0) {
    // 조각 ZIP 은 글이 아니므로 한도를 따로 (올린 파일보다 크게 부풀 수 없게)
    const partBudget: ZipBudget = { left: Math.max(zip.length * 2, 1024 * 1024) };
    entries = [...entries.filter((e) => !PART.test(e.path)), ...parts.flatMap((p) => readZip(p.read(partBudget)))];
  }

  const md = entries.filter((e) => /\.md$/i.test(e.path));
  const csv = entries.filter((e) => /\.csv$/i.test(e.path));
  if (md.length === 0 && csv.length === 0) {
    if (entries.some((e) => /\.html?$/i.test(e.path))) {
      throw new NotionExportError('HTML_EXPORT', 'HTML 내보내기입니다. 노션에서 "Markdown & CSV" 형식으로 다시 내보내 주세요.');
    }
    throw new NotionExportError('NO_NOTION_FILES', '노션 "Markdown & CSV" 내보내기가 아닙니다.');
  }

  // 데이터베이스마다 '_all.csv' 를 먼저 (모든 행·칸)
  const byBase = new Map<string, ZipEntry>();
  for (const e of csv) {
    const base = e.path.replace(/_all\.csv$|\.csv$/i, '');
    if (!byBase.has(base) || /_all\.csv$/i.test(e.path)) byBase.set(base, e);
  }
  const rowDirs = new Map<string, string>();
  for (const base of byBase.keys()) {
    rowDirs.set(base, base);
    rowDirs.set(base.replace(ID_SUFFIX, ''), base);
  }
  const pages: NotionPage[] = [];
  const rowPages = new Map<string, NotionPage[]>();
  for (const e of md) {
    const page = toPage(e, budget);
    const db = rowDirs.get(path.posix.dirname(e.path));
    if (db) rowPages.set(db, [...(rowPages.get(db) ?? []), page]);
    else pages.push(page);
  }
  return {
    pages,
    databases: [...byBase].map(([base, e]) => toDatabase(e, rowPages.get(base) ?? [], budget)),
    attachments: entries.filter((e) => !/\.(md|csv)$/i.test(e.path)).map((e) => path.posix.basename(e.path)),
  };
}
