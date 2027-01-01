const LANGS = ['ko', 'en', 'ja'];
const LANG_NAME = { ko: '한국어', en: '영어', ja: '일본어' };
const CHUNK = 100;
const $ = (id) => document.getElementById(id);

let catalog = { root: '', locations: [], rows: [] };
/** 저장 안 한 것: 칸 번호 → { location, path, lang, value, base, outside } */
const edits = new Map();
/** 저장 검사에 걸린 칸: 칸 번호 → 설명 */
const problems = new Map();
let visible = [];
let shown = 0;
let saving = false;

const cellId = (row, lang) => JSON.stringify([row.location, row.path, lang]);
const nameOf = (id) => catalog.locations.find((l) => l.id === id)?.name ?? id;
const label = (x) => `${nameOf(x.location)} · ${x.path.join('.')} · ${LANG_NAME[x.lang]}`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function notice(text, ok = false) {
  $('notice').textContent = text;
  $('notice').classList.toggle('ok', ok);
  $('notice').hidden = text === '';
}

function updateStatus() {
  $('unsaved').textContent = `저장 안 한 것 ${edits.size}건`;
  $('unsaved').classList.toggle('dirty', edits.size > 0);
  $('save').disabled = edits.size === 0 || saving;
  $('problem-label').hidden = problems.size === 0;
  if (problems.size === 0) $('problem').checked = false;
  document.title = `${edits.size > 0 ? `(${edits.size}) ` : ''}Fieldstack 문구 편집`;
}

// ── 표 ─────────────────────────────────────────────

function cell(row, lang) {
  const id = cellId(row, lang);
  const original = row.values[lang];
  const box = el('div', 'cell');
  const input = el('textarea');
  input.rows = 1;
  input.lang = lang;
  input.spellcheck = false;
  input.setAttribute('aria-label', `${row.path.join('.')} ${LANG_NAME[lang]}`);
  input.value = edits.get(id)?.value ?? original ?? '';
  const undo = el('button', '', '되돌리기');
  undo.type = 'button';
  const note = el('div', 'note');
  const bad = el('div', 'bad-text');
  box.append(input, undo, note, bad);

  const paint = () => {
    const edit = edits.get(id);
    box.classList.toggle('edited', Boolean(edit));
    box.classList.toggle('missing', original === null);
    box.classList.toggle('bad', problems.has(id));
    undo.hidden = !edit;
    const notes = [];
    if (original === null) notes.push('번역 없음');
    else if (original === '') notes.push('빈 글로 저장돼 있음');
    else if (original !== original.trim()) notes.push('앞이나 끝에 빈칸이 있는 문구');
    if (edit?.outside) notes.push(`고치는 사이 파일의 글이 바뀜: ${original ?? '(없어짐)'}`);
    note.textContent = notes.join(' · ');
    bad.textContent = problems.get(id) ?? '';
  };
  input.addEventListener('input', () => {
    if (input.value === (original ?? '')) edits.delete(id);
    else {
      const old = edits.get(id);
      edits.set(id, { location: row.location, path: row.path, lang, value: input.value, base: original, outside: old?.outside });
    }
    problems.delete(id);
    paint();
    updateStatus();
  });
  undo.addEventListener('click', () => {
    edits.delete(id);
    problems.delete(id);
    input.value = original ?? '';
    paint();
    updateStatus();
    input.focus();
  });
  paint();
  return box;
}

function usageView({ files, dynamic }) {
  if (files.length === 0) return el('div', 'note', '코드에서 찾지 못함');
  const box = el('details');
  const total = files.reduce((sum, [, n]) => sum + n, 0);
  box.append(el('summary', '', dynamic ? `앞부분이 같은 곳 ${total}곳` : `쓰이는 곳 ${total}곳`));
  for (const [file, n] of files) box.append(el('div', '', `${file} (${n})`));
  return box;
}

function rowView(row) {
  const view = el('div', 'row');
  const key = el('div', 'key', row.path.join('.'));
  key.append(usageView(row.usage));
  view.append(el('div', 'place', nameOf(row.location)), key, ...LANGS.map((lang) => cell(row, lang)));
  return view;
}

function renderMore() {
  if (shown >= visible.length) return;
  $('rows').append(...visible.slice(shown, shown + CHUNK).map(rowView));
  shown += CHUNK;
}

/** 거르기는 조건을 바꿀 때만 다시 한다 — 고치는 도중에 줄이 사라지지 않게 */
function applyFilters() {
  const words = $('search').value.trim().toLowerCase();
  const location = $('location').value;
  const section = $('section').value;
  const missing = $('missing').value;
  visible = catalog.rows.filter((row) => {
    if (location && row.location !== location) return false;
    if (section && row.path[0] !== section) return false;
    const ids = LANGS.map((lang) => cellId(row, lang));
    if ($('edited').checked && !ids.some((id) => edits.has(id))) return false;
    if ($('problem').checked && !ids.some((id) => problems.has(id))) return false;
    const absent = LANGS.filter((lang) => row.values[lang] === null);
    if (missing === 'any' && absent.length === 0) return false;
    if (missing === 'only' && absent.length !== LANGS.length - 1) return false;
    if (LANGS.includes(missing) && !absent.includes(missing)) return false;
    if (!words) return true;
    const texts = [row.path.join('.'), ...LANGS.flatMap((lang, i) => [row.values[lang] ?? '', edits.get(ids[i])?.value ?? ''])];
    return texts.some((text) => text.toLowerCase().includes(words));
  });
  $('rows').replaceChildren();
  shown = 0;
  renderMore();
  $('count').textContent = `${visible.length} / ${catalog.rows.length}개`;
}

function fillSections() {
  const location = $('location').value;
  const before = $('section').value;
  const names = [...new Set(catalog.rows.filter((r) => r.location === location && r.path.length > 1).map((r) => r.path[0]))];
  $('section').replaceChildren(new Option('구역 모두', ''), ...names.map((n) => new Option(n, n)));
  $('section').value = names.includes(before) ? before : '';
  $('section').hidden = names.length === 0;
}

// ── 읽기·저장 ──────────────────────────────────────

async function request(url, options) {
  let res;
  try {
    res = await fetch(url, options);
  } catch {
    throw new Error('편집 도구에 연결할 수 없습니다. 도구 창이 켜져 있는지 확인하세요. 고친 것은 이 화면에 그대로 있습니다.');
  }
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  return body;
}

/** 파일을 다시 읽는다. 저장 안 한 것은 그대로 두고, 그 사이 파일의 글이 바뀐 칸은 표시한다 */
async function load() {
  catalog = await request('/api/catalog');
  const rows = new Map(catalog.rows.map((row) => [JSON.stringify([row.location, row.path]), row]));
  for (const [id, edit] of edits) {
    const now = rows.get(JSON.stringify([edit.location, edit.path]))?.values[edit.lang] ?? null;
    if (now === edit.value) edits.delete(id);
    else if (now !== edit.base) Object.assign(edit, { base: now, outside: true });
  }
  problems.clear();
  $('root').textContent = catalog.root;
  const before = $('location').value;
  $('location').replaceChildren(
    new Option('위치 모두', ''),
    ...catalog.locations.map((l) => new Option(`${l.name}${l.error ? ' (읽지 못함)' : ''}`, l.id)),
  );
  $('location').value = catalog.locations.some((l) => l.id === before) ? before : '';
  fillSections();
  updateStatus();
  applyFilters();
}

const warnings = () =>
  catalog.locations.flatMap((l) => [...(l.error ? [l.error] : []), ...l.warnings].map((w) => `${l.name}: ${w}`)).join('\n');

function askBlank(blanks) {
  const dialog = $('confirm');
  $('blank-list').replaceChildren(...blanks.map((b) => el('li', '', label(b))));
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}

async function send(allowBlank) {
  const hashes = Object.fromEntries(catalog.locations.map((l) => [l.id, l.hashes]));
  const list = [...edits.values()].map(({ location, path, lang, value }) => ({ location, path, lang, value }));
  return request('/api/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ edits: list, hashes, allowBlank }),
  });
}

const savedLines = (saved) => saved.map((s) => `${s.name} — ${s.keys}개${s.created ? ' (새 파일)' : ''}`).join('\n');

async function save() {
  if (saving || edits.size === 0) return;
  saving = true;
  updateStatus();
  $('rows').inert = true; // 보낸 것과 화면이 달라지지 않게
  try {
    problems.clear();
    let result = await send(false);
    if (result.status === 'blank') {
      if (!(await askBlank(result.blanks))) return notice('저장하지 않았습니다.');
      result = await send(true);
    }
    if (result.status === 'saved') {
      await load();
      notice(result.saved.length > 0 ? `저장했습니다.\n${savedLines(result.saved)}` : '바뀐 것이 없습니다.', true);
    } else if (result.status === 'conflict') {
      const files = result.conflicts.map((c) => `${c.file}: ${c.reason}`).join('\n');
      notice(`저장하지 않았습니다. [다시 읽기]를 누른 뒤 다시 저장하세요. 고친 것은 남아 있습니다.\n${files}`);
    } else if (result.status === 'placeholders') {
      for (const p of result.problems) {
        const show = (list) => (list.length > 0 ? list.join(' ') : '없음');
        problems.set(cellId(p, p.lang), `자리 표시가 한국어와 다릅니다.\n한국어: ${show(p.expected)}\n이 칸: ${show(p.actual)}`);
      }
      for (const id of ['search', 'location', 'section', 'missing']) $(id).value = '';
      fillSections();
      $('edited').checked = false;
      $('problem').checked = true;
      applyFilters();
      notice(`저장하지 않았습니다. 자리 표시가 한국어와 다른 칸이 ${problems.size}개 있습니다.\n${result.problems.map(label).join('\n')}`);
    } else {
      await load();
      notice(`${result.file} 을 쓰지 못했습니다: ${result.reason}\n${result.saved.length > 0 ? `먼저 저장된 것:\n${savedLines(result.saved)}` : '저장된 파일은 없습니다.'}`);
    }
  } catch (error) {
    notice(error.message);
  } finally {
    saving = false;
    $('rows').inert = false;
    updateStatus();
  }
}

// ── 조작 ───────────────────────────────────────────

let timer;
$('search').addEventListener('input', () => {
  clearTimeout(timer);
  timer = setTimeout(applyFilters, 150);
});
$('location').addEventListener('change', () => {
  fillSections();
  applyFilters();
});
for (const id of ['section', 'missing', 'edited', 'problem']) $(id).addEventListener('change', applyFilters);
$('save').addEventListener('click', save);
$('reload').addEventListener('click', () => {
  load().then(() => notice(warnings()), (error) => notice(error.message));
});
document.addEventListener('keydown', (event) => {
  // 한글 입력 상태에서는 key 가 's' 가 아니라서 자판 자리(code)도 본다
  if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.code === 'KeyS' || event.key.toLowerCase() === 's')) {
    event.preventDefault();
    if (!$('confirm').open) save();
  }
});
window.addEventListener('beforeunload', (event) => {
  if (edits.size > 0) event.preventDefault();
});
new IntersectionObserver(([entry]) => entry.isIntersecting && renderMore(), { rootMargin: '800px' }).observe($('more'));

load().then(() => notice(warnings()), (error) => notice(error.message));
