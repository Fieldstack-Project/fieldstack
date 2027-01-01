// 언어 파일 찾기·읽기·저장.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { placeholders, samePlaceholders } from './check.mjs';
import { leaves, scan, setValue } from './json-text.mjs';

export const LANGS = /** @type {const} */ (['ko', 'en', 'ja']);
/** @typedef {typeof LANGS[number]} Lang */
/** @typedef {{ location: string, path: string[], lang: Lang, value: string }} Edit */
/** @typedef {{ id: string, name: string, hashes: Record<string, string | null>, counts: Record<string, number>, warnings: string[], error?: string }} LocationInfo */

const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'public', 'coverage']);

/** ko.json·en.json·ja.json 이 있는 locales 폴더 모두 @param {string} root */
export function findLocations(root) {
  /** @type {{ id: string, name: string, dir: string }[]} */
  const out = [];
  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP.has(entry.name) || entry.name.startsWith('.')) continue;
      const next = `${dir}/${entry.name}`;
      if (entry.name === 'locales' && LANGS.some((l) => fs.existsSync(path.join(root, next, `${l}.json`)))) {
        out.push({ id: next, name: nameOf(next), dir: path.join(root, next) });
      } else walk(next);
    }
  };
  for (const top of ['apps', 'packages', 'modules']) {
    if (fs.existsSync(path.join(root, top))) walk(top);
  }
  return out;
}

/** @param {string} id */
function nameOf(id) {
  const [top, name] = id.split('/');
  if (top === 'apps') return name === 'web' ? '코어' : `코어(${name})`;
  return top === 'modules' ? `모듈 ${name}` : `패키지 ${name}`;
}

/** @param {string} file */
function readFile(file) {
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); // BOM 은 여기서 빠진다
  return { text, hash: createHash('sha256').update(bytes).digest('hex'), root: scan(text) };
}

/** 한 위치의 세 언어 파일 @param {{ dir: string }} location */
function readLocation(location) {
  return LANGS.map((lang) => {
    const file = path.join(location.dir, `${lang}.json`);
    try {
      return { lang, file, data: readFile(file) };
    } catch (error) {
      throw new Error(`${lang}.json 을 읽을 수 없습니다: ${error instanceof Error ? error.message : error}`);
    }
  });
}

/** 모든 언어 파일을 한 표로 @param {string} root */
export function loadCatalog(root) {
  /** @type {LocationInfo[]} */
  const locations = [];
  /** @type {{ location: string, path: string[], values: Record<string, string | null> }[]} */
  const rows = [];
  for (const location of findLocations(root)) {
    /** @type {LocationInfo} */
    const info = { id: location.id, name: location.name, hashes: {}, counts: {}, warnings: [] };
    locations.push(info);
    try {
      /** @type {Map<string, { location: string, path: string[], values: Record<string, string | null> }>} */
      const byKey = new Map();
      for (const { lang, data } of readLocation(location)) {
        info.hashes[lang] = data?.hash ?? null;
        const found = data ? leaves(data.root) : { leaves: [], duplicates: [], skipped: [] };
        info.counts[lang] = found.leaves.length;
        for (const key of found.duplicates) info.warnings.push(`${lang}.json 에 '${key}' 키가 두 번 있습니다 (앱은 뒤의 것만 씀).`);
        for (const key of found.skipped) info.warnings.push(`${lang}.json 의 '${key}' 는 글자가 아니라서 표에 없습니다.`);
        for (const leaf of found.leaves) {
          const id = JSON.stringify(leaf.path);
          let row = byKey.get(id);
          if (!row) byKey.set(id, (row = { location: location.id, path: leaf.path, values: { ko: null, en: null, ja: null } }));
          row.values[lang] = leaf.value;
        }
      }
      rows.push(...byKey.values());
    } catch (error) {
      info.error = error instanceof Error ? error.message : String(error);
    }
  }
  return { locations, rows };
}

/**
 * 고친 것을 저장한다. 하나라도 걸리면 아무 파일도 쓰지 않는다.
 * @param {string} root
 * @param {{ edits: Edit[], hashes: Record<string, Record<string, string | null>>, allowBlank?: boolean }} request
 */
export function saveEdits(root, { edits, hashes, allowBlank = false }) {
  const known = new Map(findLocations(root).map((l) => [l.id, l]));
  /** @type {Map<string, Edit[]>} */
  const byLocation = new Map();
  for (const edit of edits) byLocation.set(edit.location, [...(byLocation.get(edit.location) ?? []), edit]);

  const conflicts = [];
  const problems = [];
  /** @type {{ location: string, path: string[], lang: Lang }[]} */
  const blanks = [];
  const writes = [];

  for (const [id, list] of byLocation) {
    const location = known.get(id);
    if (!location) {
      conflicts.push({ file: id, reason: '언어 파일 폴더가 없어졌습니다.' });
      continue;
    }
    let files;
    try {
      files = readLocation(location);
    } catch (error) {
      conflicts.push({ file: id, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    // 고치지 않은 언어도 본다 — 사용자가 본 한국어를 기준으로 검사하기 때문
    const changed = files.filter(({ lang, data }) => (data?.hash ?? null) !== (hashes[id]?.[lang] ?? null));
    if (changed.length > 0) {
      for (const { lang } of changed) conflicts.push({ file: `${id}/${lang}.json`, reason: '읽은 뒤 밖에서 바뀌었습니다.' });
      continue;
    }

    /** @type {Map<string, Record<string, string | null>>} */
    const before = new Map();
    for (const { lang, data } of files) {
      for (const leaf of data ? leaves(data.root).leaves : []) {
        const key = JSON.stringify(leaf.path);
        before.set(key, { ...(before.get(key) ?? {}), [lang]: leaf.value });
      }
    }
    const after = new Map(before);
    const real = list.filter((e) => {
      const key = JSON.stringify(e.path);
      const old = before.get(key)?.[e.lang];
      if (old === e.value || (old === undefined && e.value === '')) return false;
      after.set(key, { ...(after.get(key) ?? {}), [e.lang]: e.value });
      if (e.value.trim() === '') blanks.push({ location: id, path: e.path, lang: e.lang });
      return true;
    });

    for (const key of new Set(real.map((e) => JSON.stringify(e.path)))) {
      const values = after.get(key) ?? {};
      if (!values.ko) continue; // 기준이 없음 (일부러 비운 한국어 포함)
      for (const lang of LANGS) {
        const value = values[lang];
        if (lang === 'ko' || !value || value.trim() === '' || samePlaceholders(values.ko, value)) continue;
        problems.push({ location: id, path: JSON.parse(key), lang, expected: placeholders(values.ko), actual: placeholders(value) });
      }
    }

    const roots = files.flatMap(({ data }) => (data ? [data.root] : []));
    const sample = files.find(({ data }) => data)?.data?.text ?? '{}\n';
    for (const { lang, file, data } of files) {
      const mine = real.filter((e) => e.lang === lang);
      if (mine.length === 0) continue;
      let text = data?.text ?? `{}${/\r?\n$/.exec(sample)?.[0] ?? ''}`;
      for (const e of mine) text = setValue(text, e.path, e.value, roots, sample);
      writes.push({ file, name: `${id}/${lang}.json`, text, keys: mine.length, created: !data });
    }
  }

  if (conflicts.length > 0) return { status: 'conflict', conflicts };
  if (problems.length > 0) return { status: 'placeholders', problems };
  if (blanks.length > 0 && !allowBlank) return { status: 'blank', blanks };
  /** @type {{ name: string, keys: number, created: boolean }[]} */
  const saved = [];
  for (const { file, name, text, keys, created } of writes) {
    try {
      fs.writeFileSync(file, text, { encoding: 'utf-8', flag: created ? 'wx' : 'w' });
    } catch (error) {
      return { status: 'failed', saved, file: name, reason: error instanceof Error ? error.message : String(error) };
    }
    saved.push({ name, keys, created });
  }
  return { status: 'saved', saved };
}
