import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../lib/app.mjs';
import { findLocations, loadCatalog, saveEdits } from '../lib/catalog.mjs';
import { placeholders, samePlaceholders } from '../lib/check.mjs';
import { leaves, scan, setValue } from '../lib/json-text.mjs';
import { findUsage } from '../lib/usage.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const WEB = 'apps/web/src/i18n/locales';
const MEDIA = 'modules/media/frontend/locales';
const KO = '{\n  "nav": {\n    "home": "홈",\n    "hello": "{{name}}님",\n    "end": "끝"\n  },\n  "last": "마지막"\n}\n';
const EN = '{\n  "nav": {\n    "home": "Home",\n    "hello": "Hi {{name}}"\n  },\n  "last": "Last"\n}\n';

let root;
const file = (name) => path.join(root, name);
const read = (name) => fs.readFileSync(file(name), 'utf-8');
function put(name, text) {
  fs.mkdirSync(path.dirname(file(name)), { recursive: true });
  fs.writeFileSync(file(name), text);
}
const hashes = () => Object.fromEntries(loadCatalog(root).locations.map((l) => [l.id, l.hashes]));
const edit = (lang, key, value, location = WEB) => ({ location, path: key.split('.'), lang, value });
const save = (edits, more = {}) => saveEdits(root, { edits, hashes: hashes(), ...more });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-i18n-'));
  put(`${WEB}/ko.json`, KO);
  put(`${WEB}/en.json`, EN);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('읽기', () => {
  it('locales 폴더를 모두 찾고 빌드 결과·의존성은 뺀다', () => {
    put(`${MEDIA}/ko.json`, '{}');
    put('apps/web/dist/locales/ko.json', '{}');
    put('packages/x/node_modules/y/locales/ko.json', '{}');
    expect(findLocations(root).map((l) => [l.id, l.name])).toEqual([[WEB, '코어'], [MEDIA, '모듈 media']]);
  });

  it('세 언어를 한 줄로 모으고 없는 번역은 null', () => {
    const { rows, locations } = loadCatalog(root);
    expect(rows.find((r) => r.path.join('.') === 'nav.end')?.values).toEqual({ ko: '끝', en: null, ja: null });
    expect(locations[0].counts).toEqual({ ko: 4, en: 3, ja: 0 });
  });

  it('겹친 키는 뒤의 것을 쓰고 알린다', () => {
    const found = leaves(scan('{"a": "1", "a": {"b": "2"}, "n": [1, {"x": "y"}]}'));
    expect(found).toEqual({ leaves: [{ path: ['a', 'b'], value: '2' }], duplicates: ['a'], skipped: ['n'] });
  });

  it('깨진 파일은 그 위치만 오류로', () => {
    put(`${MEDIA}/ko.json`, '{ "a": ');
    const { locations, rows } = loadCatalog(root);
    expect(locations.find((l) => l.id === MEDIA)?.error).toContain('ko.json');
    expect(rows).toHaveLength(4);
  });

  it('실제 언어 파일: 겹친 키가 없고, JSON.parse 와 같은 값을 읽고, 같은 값으로 다시 쓰면 글자가 그대로다', () => {
    const found = findLocations(REPO);
    expect(found.length).toBeGreaterThanOrEqual(4);
    for (const { dir } of found) {
      for (const name of fs.readdirSync(dir)) {
        const text = fs.readFileSync(path.join(dir, name), 'utf-8');
        const { leaves: list, duplicates } = leaves(scan(text));
        expect(duplicates, `${dir}/${name} 에 두 번 있는 키`).toEqual([]);
        for (const { path: keys, value } of list) expect(keys.reduce((o, k) => o[k], JSON.parse(text))).toBe(value);
        for (const { path: keys, value } of list.slice(0, 20)) expect(setValue(text, keys, value)).toBe(text);
      }
    }
  });
});

describe('쓰기', () => {
  it('바뀐 값만 바뀌고 CRLF·서식·이스케이프·파일 끝은 그대로', () => {
    const text = '{\r\n    "b": "\\u00e9",\r\n    "one": { "x": "1", "y": "2" },\r\n    "a": "옛"\r\n}';
    put(`${WEB}/ko.json`, text);
    put(`${WEB}/en.json`, '{}');
    expect(save([edit('ko', 'a', '새 "글"\n둘째 줄')]).status).toBe('saved');
    expect(read(`${WEB}/ko.json`)).toBe(text.replace('"옛"', '"새 \\"글\\"\\n둘째 줄"'));
    expect(read(`${WEB}/en.json`)).toBe('{}');
  });

  it('빠진 키는 한국어 파일의 순서 자리에 넣는다', () => {
    expect(save([edit('en', 'nav.end', 'End')])).toEqual({
      status: 'saved',
      saved: [{ name: `${WEB}/en.json`, keys: 1, created: false }],
    });
    expect(read(`${WEB}/en.json`)).toBe(EN.replace('"Hi {{name}}"', '"Hi {{name}}",\n    "end": "End"'));
  });

  it('맨 앞·없는 묶음·한 줄 객체에도 넣는다', () => {
    const ref = [scan('{"z": {"q": {"r": "1"}}, "a": "2", "o": {"x": "1", "y": "2"}}')];
    const text = '{\n  "a": "2",\n  "o": { "y": "2" }\n}\n';
    expect(setValue(text, ['z', 'q', 'r'], '1', ref)).toBe(
      '{\n  "z": {\n    "q": {\n      "r": "1"\n    }\n  },\n  "a": "2",\n  "o": { "y": "2" }\n}\n',
    );
    expect(setValue(text, ['o', 'x'], '1', ref)).toBe('{\n  "a": "2",\n  "o": { "x": "1", "y": "2" }\n}\n');
  });

  it('일본어 파일을 같은 자리·형식으로 만든다 (고친 순서와 상관없이 키는 한국어 순서)', () => {
    const crlf = (s) => s.replaceAll('\n', '\r\n');
    put(`${WEB}/ko.json`, crlf(KO));
    const result = save([edit('ja', 'last', '最後'), edit('ja', 'nav.hello', '{{name}}さん'), edit('ja', 'nav.home', 'ホーム')]);
    expect(result).toEqual({ status: 'saved', saved: [{ name: `${WEB}/ja.json`, keys: 3, created: true }] });
    const bytes = fs.readFileSync(file(`${WEB}/ja.json`));
    expect(bytes[0]).toBe('{'.charCodeAt(0)); // BOM 없음
    expect(bytes.toString('utf-8')).toBe(
      crlf('{\n  "nav": {\n    "home": "ホーム",\n    "hello": "{{name}}さん"\n  },\n  "last": "最後"\n}\n'),
    );
  });

  it('탭 들여쓰기도 새 파일에 따라간다', () => {
    put(`${WEB}/ko.json`, '{\n\t"a": {\n\t\t"b": "가"\n\t}\n}');
    save([edit('ja', 'a.b', 'あ')]);
    expect(read(`${WEB}/ja.json`)).toBe('{\n\t"a": {\n\t\t"b": "あ"\n\t}\n}');
  });
});

describe('저장 검사', () => {
  it('자리 표시: 순서·빈칸은 상관없고 이름·괄호·태그가 다르면 다르다', () => {
    expect(placeholders('{{ b }} {{a}} {{a}}')).toEqual(['{{a}}', '{{b}}']);
    expect(samePlaceholders('{{a}} <strong>{{b}}</strong>', '<strong>{{b}}</strong> {{a}}')).toBe(true);
    for (const wrong of ['{a}', '{{a}', '{{b}}', 'a', '{{a}} {{c}}', '<strong>{{a}}']) {
      expect(samePlaceholders('{{a}}', wrong), wrong).toBe(false);
    }
    expect(samePlaceholders('"<표시 이름>"', '"<display name>"')).toBe(true);
  });

  it('자리 표시가 다르면 다른 고침까지 아무것도 쓰지 않는다', () => {
    const result = save([edit('en', 'nav.hello', 'Hi {name}'), edit('ko', 'last', '맨 끝')]);
    expect(result).toMatchObject({ status: 'placeholders', problems: [{ lang: 'en', expected: ['{{name}}'], actual: ['{name}'] }] });
    expect([read(`${WEB}/ko.json`), read(`${WEB}/en.json`)]).toEqual([KO, EN]);
  });

  it('한국어의 자리 표시를 바꾸면 고치지 않은 영어 칸이 걸린다', () => {
    expect(save([edit('ko', 'nav.hello', '{{user}}님')])).toMatchObject({ status: 'placeholders', problems: [{ lang: 'en' }] });
    expect(save([edit('ko', 'nav.hello', '{{user}}님'), edit('en', 'nav.hello', 'Hi {{user}}')]).status).toBe('saved');
  });

  it('빈 칸은 확인을 받아야 저장한다', () => {
    const edits = [edit('en', 'last', '')];
    expect(save(edits)).toMatchObject({ status: 'blank', blanks: [{ lang: 'en', path: ['last'] }] });
    expect(read(`${WEB}/en.json`)).toBe(EN);
    expect(save(edits, { allowBlank: true }).status).toBe('saved');
    expect(read(`${WEB}/en.json`)).toBe(EN.replace('"Last"', '""'));
  });

  it('읽은 뒤 밖에서 바뀐 파일은 덮어쓰지 않는다 (새로 생긴 파일도)', () => {
    const old = hashes();
    const outside = EN.replace('Last', 'Changed');
    put(`${WEB}/en.json`, outside);
    const result = saveEdits(root, { edits: [edit('en', 'last', 'Mine')], hashes: old });
    expect(result).toMatchObject({ status: 'conflict', conflicts: [{ file: `${WEB}/en.json` }] });
    expect(read(`${WEB}/en.json`)).toBe(outside);

    const before = hashes();
    put(`${WEB}/ja.json`, '{}');
    expect(saveEdits(root, { edits: [edit('ja', 'last', '最後')], hashes: before }).status).toBe('conflict');
    expect(read(`${WEB}/ja.json`)).toBe('{}');
  });

  it('목록에 없는 위치에는 쓰지 않는다', () => {
    expect(save([edit('ko', 'a', 'x', '../밖')]).status).toBe('conflict');
  });
});

it('쓰이는 곳: 그대로 쓴 키, 복수형, 앞부분만 맞는 키', () => {
  put('apps/web/src/A.tsx', 't("nav.home"); t("nav.home"); t("n.files", { count }); t(`status.${s}`); x = "last";');
  put('modules/media/frontend/B.tsx', "t('nav.home')");
  const rows = ['nav.home', 'n.files_other', 'status.on', 'last'].map((k) => ({ location: WEB, path: k.split('.') }));
  expect(findUsage(root, rows)).toEqual([
    { files: [['apps/web/src/A.tsx', 2], ['modules/media/frontend/B.tsx', 1]], dynamic: false },
    { files: [['apps/web/src/A.tsx', 1]], dynamic: false },
    { files: [['apps/web/src/A.tsx', 1]], dynamic: true },
    { files: [], dynamic: false },
  ]);
});

describe('서버', () => {
  let server;
  let port;
  beforeEach(async () => {
    server = createApp(root);
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    port = server.address().port;
  });
  afterEach(() => new Promise((done) => server.close(done)));

  const call = (method, url, headers = {}, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.end(body);
    });

  it('읽고 저장한다', async () => {
    expect((await call('GET', '/')).text).toContain('문구 편집');
    const catalog = JSON.parse((await call('GET', '/api/catalog')).text);
    const body = JSON.stringify({ edits: [edit('en', 'last', 'End')], hashes: { [WEB]: catalog.locations[0].hashes } });
    const headers = { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` };
    expect(JSON.parse((await call('POST', '/api/save', headers, body)).text).status).toBe('saved');
    expect(read(`${WEB}/en.json`)).toContain('"End"');
    expect((await call('POST', '/api/save', headers, '{"edits":[{"lang":"fr"}],"hashes":{}}')).status).toBe(400);
  });

  it('다른 사이트에서 온 요청과 다른 이름으로 연 요청은 거절한다', async () => {
    const json = { 'content-type': 'application/json' };
    expect((await call('POST', '/api/save', { ...json, origin: 'https://evil.example' }, '{}')).status).toBe(403);
    expect((await call('POST', '/api/save', json, '{}')).status).toBe(403);
    expect((await call('GET', '/api/catalog', { host: `evil.example:${port}` })).status).toBe(403);
    expect((await call('GET', '/../package.json')).status).toBe(404);
  });
});
