// 언어 파일(JSON) 글자를 그대로 두고 값 하나만 바꾸는 도구.
// JSON.parse → JSON.stringify 로 다시 쓰면 서식·겹친 키가 사라지므로, 자리를 기억해 그 자리만 바꾼다.

/**
 * @typedef {{ type: 'string', start: number, end: number, value: string }} StringNode
 * @typedef {{ type: 'other', start: number, end: number }} OtherNode
 * @typedef {{ key: string, start: number, node: JsonNode }} Member
 * @typedef {{ type: 'object', start: number, end: number, members: Member[] }} ObjectNode
 * @typedef {StringNode | OtherNode | ObjectNode} JsonNode
 */

const SPACE = /[ \t\r\n]*/y;
const STRING = /"(?:[^"\\]|\\.)*"/y;
const SCALAR = /-?\d[\d.eE+-]*|true|false|null/y;

/** 글자 → 자리가 적힌 나무. 문법이 틀리면 SyntaxError @param {string} text @returns {ObjectNode} */
export function scan(text) {
  JSON.parse(text); // 문법 검사는 표준 파서에 맡긴다
  let at = 0;
  /** @param {RegExp} re */
  const take = (re) => {
    re.lastIndex = at;
    const found = re.exec(text)?.[0] ?? '';
    at += found.length;
    return found;
  };
  /** @returns {JsonNode} */
  const value = () => {
    take(SPACE);
    const start = at;
    if (text[at] === '{') {
      at++;
      /** @type {Member[]} */
      const members = [];
      for (;;) {
        take(SPACE);
        if (text[at] === ',') at++;
        else if (text[at] === '}') {
          at++;
          return { type: 'object', start, end: at, members };
        } else {
          const keyStart = at;
          const key = JSON.parse(take(STRING));
          take(SPACE);
          at++; // ':'
          members.push({ key, start: keyStart, node: value() });
        }
      }
    }
    if (text[at] === '[') {
      at++;
      for (;;) {
        take(SPACE);
        if (text[at] === ',') at++;
        else if (text[at] === ']') {
          at++;
          return { type: 'other', start, end: at };
        } else value();
      }
    }
    if (text[at] === '"') {
      const raw = take(STRING);
      return { type: 'string', start, end: at, value: JSON.parse(raw) };
    }
    take(SCALAR);
    return { type: 'other', start, end: at };
  };
  const root = value();
  if (root.type !== 'object') throw new SyntaxError('맨 바깥이 { } 가 아닙니다');
  return root;
}

/** 같은 키가 두 번 있으면 뒤의 것이 쓰인다 (JSON.parse 와 같음) @param {ObjectNode} node @param {string} key */
const member = (node, key) => node.members.findLast((m) => m.key === key);

/** 화면 문구(글자 값)만 파일 순서대로 @param {ObjectNode} root */
export function leaves(root) {
  /** @type {{ path: string[], value: string }[]} */
  const out = [];
  /** @type {string[]} */
  const duplicates = [];
  /** @type {string[]} */
  const skipped = [];
  /** @param {ObjectNode} node @param {string[]} path */
  const walk = (node, path) => {
    for (const m of node.members) {
      const here = [...path, m.key];
      if (member(node, m.key) !== m) {
        duplicates.push(here.join('.'));
        continue;
      }
      if (m.node.type === 'object') walk(m.node, here);
      else if (m.node.type === 'string') out.push({ path: here, value: m.node.value });
      else skipped.push(here.join('.'));
    }
  };
  walk(root, []);
  return { leaves: out, duplicates, skipped };
}

/** @param {string} text @param {number} pos */
function indentAt(text, pos) {
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart, pos))?.[0] ?? '';
}

/**
 * 값 하나를 바꾸거나 넣은 새 글자를 돌려준다. 나머지 글자는 그대로.
 * 없는 키는 references(다른 언어 파일)의 순서에 맞는 자리에 넣는다.
 * @param {string} text @param {string[]} path @param {string} value @param {ObjectNode[]} [references]
 * @param {string} [sample] 비어 있는 새 파일일 때 줄바꿈·들여쓰기를 따라 할 글자
 */
export function setValue(text, path, value, references = [], sample = text) {
  let node = scan(text);
  const style = node.members.length > 0 ? text : sample;
  /** @type {(ObjectNode | undefined)[]} */
  let refs = references;
  let depth = 0;
  for (; depth < path.length; depth++) {
    const found = member(node, path[depth]);
    if (!found) break;
    const last = depth === path.length - 1;
    if (last && found.node.type === 'string') {
      return text.slice(0, found.node.start) + JSON.stringify(value) + text.slice(found.node.end);
    }
    if (last || found.node.type !== 'object') {
      throw new Error(`'${path.join('.')}' 자리에 다른 모양의 값이 있어 쓸 수 없습니다.`);
    }
    node = found.node;
    refs = refs.map((r) => {
      const next = r && member(r, path[depth])?.node;
      return next?.type === 'object' ? next : undefined;
    });
  }

  const key = path[depth];
  const eol = style.includes('\r\n') ? '\r\n' : '\n';
  const unit = /\n([ \t]+)"/.exec(style)?.[1] ?? '  ';
  const inline = node.members.length > 0 && !text.slice(node.start, node.members[0].start).includes('\n');
  const closeIndent = indentAt(text, node.start);
  const indent = inline ? '' : node.members.length > 0 ? indentAt(text, node.members[0].start) : closeIndent + unit;

  /** @param {number} level @returns {string} */
  const render = (level) => {
    const head = `${JSON.stringify(path[level])}: `;
    if (level === path.length - 1) return head + JSON.stringify(value);
    if (inline) return `${head}{ ${render(level + 1)} }`;
    const pad = indent + unit.repeat(level - depth);
    return `${head}{${eol}${pad}${unit}${render(level + 1)}${eol}${pad}}`;
  };
  const added = render(depth);

  if (node.members.length === 0) {
    return `${text.slice(0, node.start)}{${eol}${indent}${added}${eol}${closeIndent}}${text.slice(node.end)}`;
  }
  // 기준 파일에서 이 키보다 앞에 있는 것 중 가장 가까운, 이 파일에도 있는 키 바로 뒤
  const order = refs.find((r) => r && member(r, key))?.members.map((m) => m.key);
  /** @type {Member | undefined} */
  let previous = node.members.at(-1);
  if (order) {
    previous = undefined;
    for (let i = order.lastIndexOf(key) - 1; i >= 0 && !previous; i--) previous = member(node, order[i]);
  }
  const gap = inline ? ' ' : eol + indent;
  if (previous) return `${text.slice(0, previous.node.end)},${gap}${added}${text.slice(previous.node.end)}`;
  const first = node.members[0].start;
  return `${text.slice(0, first)}${added},${gap}${text.slice(first)}`;
}
