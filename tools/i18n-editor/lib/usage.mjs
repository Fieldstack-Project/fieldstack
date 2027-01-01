// 키가 코드 어디에서 쓰이는지 어림잡기 — 글자로 찾는 것이라 0곳이어도 안 쓰인다고 단정할 수 없다.
import fs from 'node:fs';
import path from 'node:path';

const SKIP = new Set(['node_modules', 'dist', 'build', 'public', 'locales', 'test']);

/** @param {string} root @param {string} dir @returns {string[]} */
function sources(root, dir) {
  if (!fs.existsSync(path.join(root, dir))) return [];
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const next = `${dir}/${e.name}`;
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : sources(root, next);
    return (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) || e.name === 'module.json' ? [next] : [];
  });
}

/** @param {Map<string, Map<string, number>>} map @param {string} key @param {string} file */
function add(map, key, file) {
  const files = map.get(key) ?? new Map();
  files.set(file, (files.get(file) ?? 0) + 1);
  map.set(key, files);
}

/**
 * 행마다 { files: [파일, 횟수][], dynamic } — dynamic 은 t(`status.${s}`) 처럼 앞부분만 맞은 것
 * @param {string} root @param {{ location: string, path: string[] }[]} rows
 */
export function findUsage(root, rows) {
  /** @type {Map<string, { exact: Map<string, Map<string, number>>, prefix: Map<string, Map<string, number>> }>} */
  const indexes = new Map();
  /** @param {string} location */
  const indexFor = (location) => {
    const owner = location.split('/').slice(0, 2).join('/');
    let index = indexes.get(owner);
    if (index) return index;
    index = { exact: new Map(), prefix: new Map() };
    indexes.set(owner, index);
    // 모듈은 코어 문구를 함께 쓸 수 있다 (moduleT 의 common)
    for (const dir of owner.startsWith('modules/') ? [owner] : [owner, 'modules']) {
      for (const file of sources(root, dir)) {
        const text = fs.readFileSync(path.join(root, file), 'utf-8');
        for (const m of text.matchAll(/(\bt\(\s*)?(["'`])(?:\w+:)?([\w-]+(?:\.[\w-]+)*)\2/g)) {
          // 점이 없는 키('add')는 흔한 낱말이라 t('add') 나 '모듈:add' 일 때만
          if (m[3].includes('.') || m[1] || m[0].includes(':')) add(index.exact, m[3], file);
        }
        for (const m of text.matchAll(/`(?:\w+:)?([\w-]+(?:\.[\w-]+)*)\.\$\{/g)) add(index.prefix, m[1], file);
        for (const m of text.matchAll(/translatedLabels\(\s*\w+,\s*["']([\w.-]+)["']/g)) add(index.prefix, m[1], file);
      }
    }
    return index;
  };
  return rows.map(({ location, path: keys }) => {
    const { exact, prefix } = indexFor(location);
    const key = keys.join('.');
    const hit = exact.get(key) ?? exact.get(key.replace(/_(zero|one|two|few|many|other)$/, ''));
    if (hit) return { files: [...hit], dynamic: false };
    for (let n = keys.length - 1; n > 0; n--) {
      const near = prefix.get(keys.slice(0, n).join('.'));
      if (near) return { files: [...near], dynamic: true };
    }
    return { files: [], dynamic: false };
  });
}
