// ── 노션 Markdown 읽기 (가져오기에 필요한 만큼만) ─────────────────────
//
// 노션 내보내기의 특징:
// - 표 칸 안에 줄바꿈·빈 줄이 그대로 들어간다 → 줄 끝이 '|' 로 닫힐 때까지 한 행으로 모은다.
// - 목록 안의 내용(표·토글)은 4칸 들여쓴다. 토글은 글머리표 목록으로 나온다.
// - 콜아웃은 <aside> … </aside>, 안쪽은 들여쓰지 않는다.

export interface ItemBlock {
  type: 'item';
  ordered: boolean;
  text: string;
  children: Block[];
  /** 원문 (자식 포함) */
  raw: string;
}
export interface TableBlock {
  type: 'table';
  rows: string[][];
}
export type Block =
  | { type: 'heading'; level: number; text: string }
  | { type: 'quote'; text: string }
  | { type: 'text'; text: string }
  | ItemBlock
  | TableBlock;

const ITEM = /^(\s*)([-*]|\d+\.)\s+(.*)$/;

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** 표 한 행을 칸으로. columns 를 알면 넘치는 '|' 는 마지막 칸의 글자로 본다 */
function splitRow(row: string, columns: number | null): string[] {
  const inner = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\' && inner[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '|' && (columns === null || cells.length < columns - 1)) {
      cells.push(cur);
      cur = '';
    } else cur += ch;
  }
  cells.push(cur);
  return cells.map((c) => c.replace(/<br\s*\/?>/gi, '\n').trim());
}

const SEPARATOR = /^\|?(\s*:?-{3,}:?\s*\|)+\s*(:?-{3,}:?)?\s*$/;

/** i 번째 줄에서 시작하는 표 → 행 글자들과 다음 줄 번호 */
function readTable(lines: string[], from: number): { rows: string[]; next: number } {
  const rows: string[] = [];
  let i = from;
  while (i < lines.length && lines[i]!.trimStart().startsWith('|')) {
    let row = lines[i]!.trim();
    let j = i;
    while (!(row.length > 1 && row.endsWith('|')) && j + 1 < lines.length) {
      j++;
      row += `\n${lines[j]!.trim()}`;
    }
    if (!row.endsWith('|')) break; // 닫히지 않은 행 — 표가 아님
    rows.push(row);
    i = j + 1;
  }
  return { rows, next: i };
}

export function parseMarkdown(md: string): Block[] {
  return parseLines(md.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '').split('\n'));
}

function parseLines(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const s = line.trim();
    if (s === '' || s === '<aside>' || s === '</aside>' || /^(-{3,}|\*{3,})$/.test(s)) {
      i++;
      continue;
    }
    if (s.startsWith('```')) {
      let j = i + 1;
      while (j < lines.length && !lines[j]!.trim().startsWith('```')) j++;
      out.push({ type: 'text', text: lines.slice(i + 1, j).join('\n') });
      i = j + 1;
      continue;
    }
    if (s.startsWith('|')) {
      const t = readTable(lines, i);
      if (t.rows.length > 0) {
        const sep = t.rows.find((r) => SEPARATOR.test(r));
        const columns = sep ? splitRow(sep, null).length : null;
        out.push({ type: 'table', rows: t.rows.filter((r) => !SEPARATOR.test(r)).map((r) => splitRow(r, columns)) });
        i = t.next;
        continue;
      }
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(s);
    if (h) {
      out.push({ type: 'heading', level: h[1]!.length, text: h[2]!.trim() });
      i++;
      continue;
    }
    if (s.startsWith('>')) {
      const q: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) q.push(lines[i++]!.trim().replace(/^>\s?/, ''));
      out.push({ type: 'quote', text: q.join('\n').trim() });
      continue;
    }
    const m = ITEM.exec(line);
    if (m) {
      const base = m[1]!.length;
      let j = i + 1;
      while (j < lines.length && (lines[j]!.trim() === '' || indentOf(lines[j]!) > base)) j++;
      const inner = lines.slice(i + 1, j);
      const min = Math.min(...inner.filter((l) => l.trim() !== '').map(indentOf));
      out.push({
        type: 'item',
        ordered: /\d/.test(m[2]!),
        text: m[3]!.trim(),
        children: Number.isFinite(min) ? parseLines(inner.map((l) => l.slice(Math.min(min, indentOf(l))))) : [],
        raw: lines.slice(i, j).join('\n').trimEnd(),
      });
      i = j;
      continue;
    }
    out.push({ type: 'text', text: s });
    i++;
  }
  return out;
}

// ── 글자 안의 링크·꾸밈 ──────────────────────────────────────────────

export interface Inline {
  text: string;
  url: string | null;
}

/** 여는 괄호 자리 → 짝이 맞는 닫는 괄호 자리 (없으면 -1) */
function matching(s: string, at: number, open: string, close: string): number {
  let depth = 0;
  for (let i = at; i < s.length; i++) {
    if (s[i] === open) depth++;
    else if (s[i] === close && --depth === 0) return i;
  }
  return -1;
}

/** 글자를 링크와 보통 글로 나눈다 (제목·주소에 괄호가 있어도 짝을 맞춤, 굵게·밑줄 표시는 뺌, 그림은 버림) */
export function parseInline(input: string): Inline[] {
  const s = input.replace(/\*\*/g, '').replace(/<\/?u>/g, '').replace(/<img [^>]*>/g, '').replace(/\\([\\`*_{}[\]()#+.!~|<>-])/g, '$1');
  const out: Inline[] = [];
  let plain = '';
  let i = 0;
  while (i < s.length) {
    const image = s[i] === '!' && s[i + 1] === '[';
    if (s[i] === '[' || image) {
      const start = image ? i + 1 : i;
      const close = matching(s, start, '[', ']');
      if (close > 0 && s[close + 1] === '(') {
        const end = matching(s, close + 1, '(', ')');
        if (end > 0) {
          if (plain) out.push({ text: plain, url: null });
          plain = '';
          if (!image) out.push({ text: s.slice(start + 1, close), url: s.slice(close + 2, end).trim() });
          i = end + 1;
          continue;
        }
      }
    }
    plain += s[i]!;
    i++;
  }
  if (plain) out.push({ text: plain, url: null });
  return out;
}

export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** 꾸밈을 뺀 글. 바깥 주소는 (주소)로 남기고, 내보내기 안의 링크는 글만 남긴다 */
export function plainText(input: string, opts: { urls?: boolean } = {}): string {
  return parseInline(input)
    .map((p) => (p.url && opts.urls && isWebUrl(p.url) && !p.text.includes(p.url) ? `${p.text} (${p.url})` : p.text))
    .join('')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();
}

/** 블록들 → 읽을 수 있는 글 (메모로 남길 때) */
export function blocksToText(blocks: Block[], depth = 0): string {
  const pad = '  '.repeat(depth);
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === 'item') {
      out.push(`${pad}- ${plainText(b.text, { urls: true })}`);
      const inner = blocksToText(b.children, depth + 1);
      if (inner) out.push(inner);
    } else if (b.type === 'table') {
      for (const r of b.rows) out.push(pad + r.map((c) => plainText(c, { urls: true })).join(' | '));
    } else {
      const t = plainText(b.text, { urls: true });
      if (t) out.push(t.split('\n').map((l) => pad + l).join('\n'));
    }
  }
  return out.join('\n');
}
