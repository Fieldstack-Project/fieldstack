// 편집 화면 서버. 이 컴퓨터에서 연 화면만 쓸 수 있게 Host·Origin 을 확인한다.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LANGS, loadCatalog, saveEdits } from './catalog.mjs';
import { findUsage } from './usage.mjs';

export const TOOL = 'fieldstack-i18n-editor';
const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
/** @type {Record<string, [string, string]>} */
const PAGES = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/app.css': ['app.css', 'text/css'],
};
const MAX_BODY = 20 * 1024 * 1024;

/** @param {unknown} body @returns {body is Parameters<typeof saveEdits>[1]} */
function isSaveRequest(body) {
  if (typeof body !== 'object' || body === null || !('edits' in body) || !('hashes' in body)) return false;
  return (
    typeof body.hashes === 'object' &&
    body.hashes !== null &&
    Array.isArray(body.edits) &&
    body.edits.every(
      (e) =>
        typeof e?.location === 'string' &&
        typeof e.value === 'string' &&
        LANGS.includes(e.lang) &&
        Array.isArray(e.path) &&
        e.path.length > 0 &&
        e.path.every((/** @type {unknown} */ k) => typeof k === 'string'),
    )
  );
}

/** @param {http.IncomingMessage} req */
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('보낸 내용이 너무 큽니다.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
}

/** @param {string} root */
export function createApp(root) {
  return http.createServer(async (req, res) => {
    /** @param {number} status @param {unknown} body */
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
    try {
      const host = `127.0.0.1:${req.socket.localPort}`;
      if (req.headers.host !== host) return json(403, { error: `http://${host} 주소로 여세요.` });
      const url = req.url?.split('?')[0] ?? '/';
      if (req.method === 'GET' && Object.hasOwn(PAGES, url)) {
        const [file, type] = PAGES[url];
        res.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
        return res.end(fs.readFileSync(path.join(PUBLIC, file)));
      }
      if (req.method === 'GET' && url === '/api/ping') return json(200, { tool: TOOL, root });
      if (req.method === 'GET' && url === '/api/catalog') {
        const catalog = loadCatalog(root);
        const usage = findUsage(root, catalog.rows);
        return json(200, { root, ...catalog, rows: catalog.rows.map((row, i) => ({ ...row, usage: usage[i] })) });
      }
      if (req.method === 'POST' && url === '/api/save') {
        if (req.headers.origin !== `http://${host}` || !req.headers['content-type']?.startsWith('application/json')) {
          return json(403, { error: '편집 화면에서만 저장할 수 있습니다.' });
        }
        const body = await readJson(req);
        if (!isSaveRequest(body)) return json(400, { error: '저장 요청의 모양이 올바르지 않습니다.' });
        return json(200, saveEdits(root, body));
      }
      return json(404, { error: '없는 주소입니다.' });
    } catch (error) {
      return json(500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}
