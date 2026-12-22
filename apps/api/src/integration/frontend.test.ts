import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFrontendHandlers } from '../app';
import { listenLocal } from '../test-support/listen';

// 운영 빌드의 웹 화면 내보내기: 새로 고침(아무 경로)은 index.html, API 경로는 넘김.
// 프로그램 폴더 경로에 '.' 폴더가 있어도 동작해야 한다 (예: ~/.local/…, .tmp-…).

let tmp: string;
let server: http.Server;
let url: string;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-front-'));
  const publicDir = path.join(tmp, '.hidden-parent', 'public');
  fs.mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><div id="app"></div>');
  fs.writeFileSync(path.join(publicDir, 'assets', 'a.js'), 'console.log(1)');
  const app = express();
  for (const h of createFrontendHandlers(publicDir)) app.use(h);
  app.use((_req, res) => {
    res.status(404).json({ code: 'NOT_FOUND' });
  });
  server = http.createServer(app);
  await listenLocal(server);
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('웹 화면 내보내기', () => {
  it('/ 와 새로 고침한 경로는 index.html', async () => {
    for (const p of ['/', '/some/page']) {
      const res = await fetch(`${url}${p}`, { headers: { Accept: 'text/html' } });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('id="app"');
    }
    const asset = await fetch(`${url}/assets/a.js`);
    expect(asset.status).toBe(200);
  });

  it('API 경로와 HTML이 아닌 요청은 index.html로 답하지 않는다', async () => {
    for (const p of ['/api/nope', '/auth/x', '/admin/x', '/setup/x', '/health/x']) {
      const res = await fetch(`${url}${p}`, { headers: { Accept: 'text/html' } });
      expect(res.status).toBe(404);
    }
    const json = await fetch(`${url}/some/page`, { headers: { Accept: 'application/json' } });
    expect(json.status).toBe(404);
  });
});
