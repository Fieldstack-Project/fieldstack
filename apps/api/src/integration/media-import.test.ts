import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterAll, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { ServiceRegistry } from '../service-registry';
import { fakeNotionExport, makeZip } from '../test-support/fake-notion';
import { listenLocal } from '../test-support/listen';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';

// ── 단계 16 완료 기준: 같은 노션 파일을 두 번 넣어도 작품·후기가 늘지 않는다 ──────────
// 모듈을 앱과 같은 방식(createRouter(services))으로 붙여 HTTP 로 시험한다 (예제는 가짜).
// SQLite · PostgreSQL(PGlite) — TEST_POSTGRES_URL 이 있으면 실제 PostgreSQL 에서도.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-import-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

interface Item { key: string; titleKo: string; origin: string; classification: string; selected: boolean }
interface Book { id: string; workId: string | null; title: string; ownedVolumes: number | null; totalVolumes: number | null }
interface Preview { importId: string; fileName: string; counts: Record<string, number>; items: Item[]; bookCounts: Record<string, number>; books: (Book & Item & { target: string })[] }
interface Work { id: string; titleKo: string; reviewCount: number }

async function start(db: DbProvider) {
  const services = {
    db,
    jwtManager: { verifyAccessToken: async (token: string) => ({ userId: token, email: `${token}@example.test` }) },
    serviceRegistry: ServiceRegistry.getInstance(),
  };
  const mod = (await import(path.join(REPO, 'modules', 'media', 'backend', 'index.ts'))) as {
    createRouter(s: unknown): express.Router;
    shutdown(s: unknown): void;
  };
  const app = express();
  app.use(express.json());
  app.use('/api/media', mod.createRouter(services));
  const server = http.createServer(app);
  const base = `http://127.0.0.1:${await listenLocal(server)}/api/media`;
  const call = async <T>(method: string, url: string, body?: unknown, user: string | null = USER) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(user ? { authorization: `Bearer ${user}` } : {}),
        'content-type': raw ? 'application/octet-stream' : 'application/json',
        'x-filename': encodeURIComponent('C:\\받은 파일\\가짜.zip'),
      },
      body: body === undefined ? undefined : raw ? new Uint8Array(body) : JSON.stringify(body),
    });
    const json = (await res.json()) as { data: T; code?: string };
    return { status: res.status, data: json.data, code: json.code };
  };
  /** 크기만 알리고 본문은 보내지 않는다 (큰 파일을 실제로 보내지 않고 한도를 확인) */
  const announce = (size: number) =>
    new Promise<{ status: number; code?: string }>((resolve, reject) => {
      const req = http.request(`${base}/import/notion/preview`, { method: 'POST', headers: { authorization: `Bearer ${USER}`, 'content-type': 'application/octet-stream', 'content-length': size } }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => {
          req.destroy();
          resolve({ status: res.statusCode ?? 0, code: (JSON.parse(body) as { code?: string }).code });
        });
      });
      req.on('error', reject);
      req.flushHeaders();
    });
  return {
    call,
    announce,
    close: async () => {
      mod.shutdown(services);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function scenario(db: DbProvider): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', path.join(__dirname, '..', 'migrations', 'core')).run();
  await new FileMigrationRunner(db, 'media', path.join(REPO, 'modules', 'media', 'backend', 'migrations')).run();
  for (const [id, email] of [[USER, 'u@example.test'], [OTHER, 'o@example.test']] as const) {
    await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [id, email, 'x']);
  }
  const s = await start(db);
  const preview = async (zip: Buffer, user = USER) => (await s.call<Preview>('POST', '/import/notion/preview', zip, user)).data;
  const totals = async () => {
    const works = (await s.call<Work[]>('GET', '/works')).data;
    return [works.length, works.reduce((n, w) => n + w.reviewCount, 0)];
  };
  try {
    expect((await s.call('POST', '/import/notion/preview', fakeNotionExport(), null)).status).toBe(401);

    const p1 = await preview(fakeNotionExport());
    expect(p1.fileName).toBe('가짜.zip');
    expect(await totals()).toEqual([0, 0]);
    const keys = p1.items.filter((i) => i.selected).map((i) => i.key);
    const r1 = await s.call<{ created: number; historyId: string }>('POST', '/import/notion/apply', { importId: p1.importId, keys });
    expect(r1).toMatchObject({ status: 200, data: { created: 9 } });
    const first = await totals();
    expect(first[0]).toBe(9);
    expect(first[1]).toBeGreaterThan(4);

    // 같은 파일을 다시: 전부 골라 보내도 늘지 않는다 (중복 후보는 빼고)
    const p2 = await preview(fakeNotionExport());
    expect(p2.counts).toMatchObject({ new: 0, unchanged: 9, duplicate: 2, conflict: 0 });
    const r2 = await s.call('POST', '/import/notion/apply', { importId: p2.importId, keys: p2.items.filter((i) => i.classification !== 'duplicate').map((i) => i.key) });
    expect(r2).toMatchObject({ status: 200, data: { created: 0, updated: 0, historyId: null } });
    expect(await totals()).toEqual(first);

    // 화면에서 고친 후기는 노션이 바뀌어도 그대로
    const work = (await s.call<Work[]>('GET', `/works?q=${encodeURIComponent('Starlight')}`)).data[0]!;
    const review = (await s.call<{ reviews: { id: string }[] }>('GET', `/works/${work.id}`)).data.reviews[0]!;
    await s.call('PUT', `/reviews/${review.id}`, { body: '화면에서 고침' });
    const p3 = await preview(fakeNotionExport({ review: '노션에서 고친 후기' }));
    const conflict = p3.items.filter((i) => i.classification === 'conflict');
    expect(conflict).toHaveLength(1);
    const r3 = await s.call('POST', '/import/notion/apply', { importId: p3.importId, keys: conflict.map((i) => i.key) });
    expect(r3.data).toMatchObject({ updated: 0, kept: 1, reviewsKept: 1 });
    expect((await s.call<{ reviews: { body: string }[] }>('GET', `/works/${work.id}`)).data.reviews.map((r) => r.body)).toEqual(['화면에서 고침']);

    // 도서: 이미 가져온 애니에 나중에 붙이고, 다시 넣어도 늘지 않는다
    const p4 = await preview(fakeNotionExport());
    expect(p4.bookCounts).toMatchObject({ total: 9, new: 8, duplicate: 1 });
    const cat = p4.books.find((b) => b.title === '고양이 탐정단')!;
    expect(cat.target).toMatch(/^work:/);
    const alone = p4.books.find((b) => b.title === '가짜 만화책')!;
    const bookKeys = p4.books.filter((b) => b.selected).map((b) => b.key);
    expect((await s.call('POST', '/import/notion/apply', { importId: p4.importId, keys: bookKeys, bookTargets: { [cat.key]: 'nonsense' } })).status).toBe(400);
    const r4 = await s.call<{ books: { created: number } }>('POST', '/import/notion/apply', { importId: p4.importId, keys: bookKeys, bookTargets: { [alone.key]: cat.target } });
    expect(r4).toMatchObject({ status: 200, data: { created: 0, books: { created: 8, waiting: 0 } } });
    const p5 = await preview(fakeNotionExport());
    expect(p5.bookCounts).toMatchObject({ new: 0, duplicate: 1, unchanged: 8 });
    await s.call('POST', '/import/notion/apply', { importId: p5.importId, keys: p5.books.filter((b) => b.classification === 'unchanged').map((b) => b.key) });
    const shelf = (await s.call<Book[]>('GET', '/books')).data;
    expect(shelf).toHaveLength(8);
    expect(await totals()).toEqual(first);
    const catBooks = (await s.call<{ books: Book[] }>('GET', `/works/${cat.target.slice(5)}`)).data.books;
    expect(catBooks.map((b) => [b.title, b.ownedVolumes, b.totalVolumes])).toEqual([['고양이 탐정단', 2, 8], ['가짜 만화책', 2, null], ['고양이 탐정단 소설 앤솔로지', 0, 2]]);

    // 도서 API
    const made = await s.call<Book>('POST', '/books', { title: '직접 적은 책', totalVolumes: 3, ownedVolumes: 1 });
    expect(made).toMatchObject({ status: 201, data: { workId: null, ownership: 'owned', ownedVolumes: 1 } });
    expect((await s.call('PUT', `/books/${made.data.id}`, { ownedVolumes: 9 })).code).toBe('INVALID_INPUT');
    expect((await s.call('PUT', `/books/${made.data.id}`, { ownedVolumes: 2 })).data).toMatchObject({ ownedVolumes: 2, totalVolumes: 3 });
    expect((await s.call<Book[]>('GET', `/books?q=${encodeURIComponent('직접적은')}`)).data).toHaveLength(1);
    expect((await s.call<Book[]>('GET', '/books', undefined, OTHER)).data).toEqual([]);
    expect((await s.call('DELETE', `/books/${made.data.id}`, undefined, OTHER)).status).toBe(404);
    expect((await s.call('DELETE', `/books/${made.data.id}`)).status).toBe(200);
    expect((await s.call('POST', '/books', { title: ' ' })).status).toBe(400);

    // 이력 — 본인 것만
    const history = (await s.call<{ id: string; created: number }[]>('GET', '/import/history')).data;
    expect(history.map((h) => h.created)).toEqual([8, 0, 9]);
    expect((await s.call<unknown[]>('GET', `/import/history/${history[2]!.id}`)).data).toHaveLength(9);
    expect((await s.call('GET', `/import/history/${history[2]!.id}`, undefined, OTHER)).status).toBe(404);
    expect((await s.call('GET', '/import/history/not-a-uuid')).status).toBe(404);
    expect((await s.call<unknown[]>('GET', '/import/history', undefined, OTHER)).data).toEqual([]);
    expect(await s.call('POST', '/import/notion/apply', { importId: p3.importId, keys: ['0'] }, OTHER)).toMatchObject({ status: 410, code: 'IMPORT_EXPIRED' });

    // 잘못된 파일·요청
    const upload = (b: Buffer) => s.call('POST', '/import/notion/preview', b);
    expect(await upload(Buffer.from('x'))).toMatchObject({ status: 400, code: 'NOT_ZIP' });
    expect(await upload(makeZip({ 'a.html': 'x' }))).toMatchObject({ status: 400, code: 'HTML_EXPORT' });
    expect(await upload(Buffer.alloc(0))).toMatchObject({ status: 400, code: 'NO_FILE' });
    expect(await s.announce(100 * 1024 * 1024 + 1)).toMatchObject({ status: 413, code: 'FILE_TOO_LARGE' });
    expect((await s.call('POST', '/import/notion/apply', { importId: p3.importId, keys: [] })).status).toBe(400);
  } finally {
    await s.close();
  }
}

describe('노션 가져오기 — 같은 파일을 두 번 넣어도 늘지 않음', () => {
  it('SQLite', async () => {
    const { SqliteProvider } = await import('@fieldstack/core');
    const db = new SqliteProvider({ connectionString: path.join(tmpRoot, 'fs.db') });
    await db.connect();
    try {
      await scenario(db);
    } finally {
      await db.disconnect();
    }
  }, 60_000);

  it('PostgreSQL (PGlite)', async () => {
    const pg = await createTestPg();
    const db = pgliteProvider(pg);
    await db.connect();
    try {
      await scenario(db);
    } finally {
      await pg.close();
    }
  }, 60_000);

  it.skipIf(!TEST_POSTGRES_URL)('PostgreSQL (실제 서버, TEST_POSTGRES_URL)', async () => {
    const { PostgresProvider } = await import('@fieldstack/core');
    // 시험마다 새 DB 를 만들고 끝나면 지운다 (주어진 DB 의 기존 표는 건드리지 않음)
    const admin = new PostgresProvider({ connectionString: TEST_POSTGRES_URL ?? '' });
    await admin.connect();
    const name = `fs_step16_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(TEST_POSTGRES_URL ?? '');
    url.pathname = `/${name}`;
    const db = new PostgresProvider({ connectionString: url.toString() });
    await db.connect();
    try {
      await scenario(db);
      const v = await db.query<{ v: string }>("SELECT current_setting('server_version') AS v");
      console.log(`[media-import] 실제 PostgreSQL ${v[0]?.v} 에서 통과`);
    } finally {
      await db.disconnect();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.disconnect();
    }
  }, 120_000);
});
