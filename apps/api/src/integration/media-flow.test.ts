import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterAll, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { SecretBox } from '../integrations/secret-box';
import { ServiceRegistry } from '../service-registry';
import { StorageService } from '../storage/service';
import { listenLocal } from '../test-support/listen';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';

// ── 단계 15 완료 기준 ──────────────────────────────────────────────
// 재시청(지난 완료 기록)·후속작 대기·보유 상태가 보존된다 — 앱을 다시 띄워도(새 라우터, 같은 DB·데이터 폴더).
// 다음 화 + 되돌리기, 포스터는 Core 저장소, 다른 사용자는 모든 경로에서 404.
// 모듈을 앱과 같은 방식(createRouter(services))으로 붙여 HTTP 로 시험한다.
// SQLite · PostgreSQL(PGlite) — TEST_POSTGRES_URL 이 있으면 실제 PostgreSQL 에서도.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const CORE_MIGRATIONS = path.join(__dirname, '..', 'migrations', 'core');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-flow-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

/** 1×1 PNG (가짜 포스터) */
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a1e1d7d10000000049454e44ae426082',
  'hex',
);

type Json = { success: boolean; data?: unknown; error?: string; code?: string };

interface Server {
  call<T = unknown>(method: string, url: string, body?: unknown, user?: string | null): Promise<{ status: number; json: Json & { data?: T }; headers: Headers }>;
  raw(method: string, url: string, body: Buffer, user?: string): Promise<{ status: number; body: Buffer; headers: Headers }>;
  close(): Promise<void>;
}

async function migrate(db: DbProvider): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', CORE_MIGRATIONS).run();
  await new FileMigrationRunner(db, 'media', path.join(REPO, 'modules', 'media', 'backend', 'migrations')).run();
  for (const [id, email] of [[USER, 'u@example.test'], [OTHER, 'o@example.test']] as const) {
    await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [id, email, 'x']);
  }
}

/** 앱처럼 모듈을 붙인 서버 하나 (같은 DB·데이터 폴더로 여러 번 띄우면 "재시작") */
async function startServer(db: DbProvider, dataRoot: string): Promise<Server & { storage: StorageService }> {
  const storage = new StorageService(db, new SecretBox({ env: {}, keyFile: path.join(dataRoot, 'secret.key') }), {
    localRoot: path.join(dataRoot, 'uploads'),
  });
  await storage.init();
  const services = {
    db,
    jwtManager: { verifyAccessToken: async (token: string) => ({ userId: token, email: `${token}@example.test` }) },
    storage,
    serviceRegistry: ServiceRegistry.getInstance(),
    prefs: { get: async () => ({ timezone: 'Asia/Seoul' }) },
  };
  const mod = (await import(path.join(REPO, 'modules', 'media', 'backend', 'index.ts'))) as {
    createRouter(s: unknown): express.Router;
    shutdown(s: unknown): void;
  };
  const app = express();
  app.use(express.json());
  app.use('/api/media', mod.createRouter(services));
  const server = http.createServer(app);
  const port = await listenLocal(server);
  const base = `http://127.0.0.1:${port}/api/media`;
  return {
    storage,
    call: async (method, url, body, user = USER) => {
      const headers: Record<string, string> = {};
      if (user) headers['authorization'] = `Bearer ${user}`;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(base + url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await res.text();
      return { status: res.status, json: (text ? JSON.parse(text) : { success: res.ok }) as never, headers: res.headers };
    },
    raw: async (method, url, body, user = USER) => {
      const res = await fetch(base + url, {
        method,
        headers: { authorization: `Bearer ${user}`, 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent('포스터.png') },
        body: method === 'GET' ? undefined : new Uint8Array(body),
      });
      return { status: res.status, body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
    },
    close: async () => {
      mod.shutdown(services);
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

interface Run { id: string; runNumber: number; status: string; lastEpisode: number | null; startedOn: string | null; finishedOn: string | null }
interface Entry { id: string; label: string; status: string; runs: Run[]; completedCount: number; lastAction: { summary: string } | null }
interface Work {
  id: string;
  hasPoster: boolean;
  entries: Entry[];
  reviews: { id: string; body: string | null; memo: string | null; userEditedAt: string | null }[];
  owned: { id: string; itemType: string; quantity: number | null; owned: boolean; entryId: string | null }[];
  links: { id: string; linkType: string; version: string | null; url: string }[];
  categoryIds: string[];
}

/** 보존 확인에 쓸 모양 (ID·시각 뺌) */
function shape(w: Work) {
  return {
    hasPoster: w.hasPoster,
    entries: w.entries.map((e) => ({
      label: e.label,
      status: e.status,
      completedCount: e.completedCount,
      runs: e.runs.map((r) => [r.runNumber, r.status, r.lastEpisode, r.startedOn, r.finishedOn]),
    })),
    reviews: w.reviews.map((r) => [r.body, r.memo, r.userEditedAt !== null]),
    owned: w.owned.map((o) => [o.itemType, o.quantity, o.owned, o.entryId !== null]),
    links: w.links.map((l) => [l.linkType, l.version, l.url]),
    categories: w.categoryIds.length,
  };
}

async function scenario(db: DbProvider, dataRoot: string): Promise<void> {
  let s = await startServer(db, dataRoot);
  try {
    // 인증 없음 → 401
    expect((await s.call('GET', '/works', undefined, null)).status).toBe(401);

    const cats = (await s.call<{ id: string; name: string }[]>('GET', '/categories')).json.data!;
    const top = cats.find((c) => c.name === 'TOP Pick')!;
    const created = await s.call<Work>('POST', '/works', {
      kind: 'series',
      titleKo: '가짜 시험 애니',
      titleJa: 'テスト アニメ',
      titleEn: 'Fake Test Anime',
      aliases: ['가시애'],
      tags: ['시험'],
      categoryIds: [top.id],
      entries: [
        { entryType: 'season', seqNumber: 1, label: '1기', totalEpisodes: 12 },
        { entryType: 'season', seqNumber: 2, label: '2기', totalEpisodes: 12 },
        { entryType: 'season', seqNumber: 3, label: '3기' },
        { entryType: 'oad', label: 'OAD' },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('private, no-store');
    const work = created.json.data!;
    const [s1, s2, s3] = work.entries;

    // 1기: 다음 화 12번 → 12화(마지막 화)에서 완료
    let last: Entry | null = null;
    for (let i = 0; i < 12; i++) {
      const r = await s.call<{ entry: Entry; message: string }>('POST', `/entries/${s1!.id}/next`, {});
      expect(r.status).toBe(200);
      last = r.json.data!.entry;
    }
    expect(last).toMatchObject({ status: 'completed', completedCount: 1 });
    expect((await s.call('POST', `/entries/${s1!.id}/next`, {})).json.code).toBe('NEED_REWATCH');
    // 1회차 날짜를 실제 날짜로 고침 (시험 날짜 고정)
    const run1Id = (await s.call<Work>('GET', `/works/${work.id}`)).json.data!.entries[0]!.runs[0]!.id;
    expect((await s.call('PUT', `/runs/${run1Id}`, { startedOn: '2026-01-03', finishedOn: '2026-02-20' })).status).toBe(200);
    // 재시청 → 2화까지
    expect((await s.call('POST', `/entries/${s1!.id}/rewatch`, { date: '2026-06-01' })).status).toBe(200);
    await s.call('POST', `/entries/${s1!.id}/next`, {});
    await s.call('POST', `/entries/${s1!.id}/next`, {});
    // 잘못 누름 → 되돌리기
    const wrong = await s.call<{ entry: Entry }>('POST', `/entries/${s1!.id}/next`, {});
    expect(wrong.json.data!.entry.runs[1]!.lastEpisode).toBe(3);
    expect(wrong.json.data!.entry.lastAction?.summary).toBe('3화 기록');
    const undone = await s.call<{ entry: Entry; message: string }>('POST', `/entries/${s1!.id}/undo`);
    expect(undone.status).toBe(200);
    expect(undone.json.data!.entry.runs[1]!.lastEpisode).toBe(2);

    // 2기: 완료(날짜) → 후속작 대기
    expect((await s.call('POST', `/entries/${s2!.id}/status`, { status: 'completed', date: '2026-04-10' })).status).toBe(200);
    expect((await s.call('POST', `/entries/${s2!.id}/status`, { status: 'waiting_sequel' })).status).toBe(200);
    // 3기: 아직 안 나옴 → 예정 그대로
    // 잘못된 상태·날짜
    expect((await s.call('POST', `/entries/${s3!.id}/status`, { status: 'dropped' })).status).toBe(400);
    expect((await s.call('POST', `/entries/${s3!.id}/status`, { status: 'completed', date: '2026-02-30' })).status).toBe(400);

    // 소장: 시청과 따로 — 에피소드 구매(1기)·종이책 수량·전자책 수량 미상·굿즈 미보유
    for (const o of [
      { itemType: 'episodes', entryId: s1!.id, label: '1기 구매', quantity: 12 },
      { itemType: 'paper_book', label: '원작 만화', quantity: 5, owned: true },
      { itemType: 'ebook', label: '전자책', quantity: null },
      { itemType: 'goods', label: '굿즈', quantity: 1, owned: false },
    ]) {
      expect((await s.call('POST', `/works/${work.id}/owned`, o)).status).toBe(201);
    }
    // 후기
    const review = await s.call<{ id: string }>('POST', `/works/${work.id}/reviews`, { body: '가짜 후기 본문', memo: '가짜 메모' });
    expect(review.status).toBe(201);
    expect((await s.call('PUT', `/reviews/${review.json.data!.id}`, { body: '고친 가짜 후기' })).status).toBe(200);
    // 링크: http(s)만
    expect((await s.call('POST', `/works/${work.id}/links`, { linkType: 'ott', label: '가짜 OTT', version: '무삭제판', url: 'https://ott.example.test/x' })).status).toBe(201);
    expect((await s.call('POST', `/works/${work.id}/links`, { linkType: 'wiki', url: 'javascript:alert(1)' })).status).toBe(400);
    // 포스터: 그림만, Core 저장소에 (표에는 ref)
    const up = await s.raw('POST', `/works/${work.id}/poster`, PNG);
    expect(up.status).toBe(200);
    expect((await s.raw('POST', `/works/${work.id}/poster`, Buffer.from('<html><script>alert(1)</script></html>'))).status).toBe(400);
    const got = await s.raw('GET', `/works/${work.id}/poster`, Buffer.alloc(0));
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toContain('image/png');
    expect(got.headers.get('x-content-type-options')).toBe('nosniff');
    expect(got.body.equals(PNG)).toBe(true);
    const ref = (await db.query<{ poster_ref: string }>('SELECT poster_ref FROM media_works WHERE id = $1', [work.id]))[0]!.poster_ref;
    expect(ref).toMatch(/^file:/);
    const file = await db.query<{ module: string; kind: string }>('SELECT module, kind FROM storage_files WHERE ref = $1', [ref]);
    expect(file[0]).toMatchObject({ module: 'media', kind: 'poster' });

    const before = (await s.call<Work>('GET', `/works/${work.id}`)).json.data!;
    const expected = {
      hasPoster: true,
      entries: [
        { label: '1기', status: 'watching', completedCount: 1, runs: [[1, 'completed', 12, '2026-01-03', '2026-02-20'], [2, 'watching', 2, '2026-06-01', null]] },
        { label: '2기', status: 'waiting_sequel', completedCount: 1, runs: [[1, 'completed', 12, null, '2026-04-10']] }, // 시작 날짜는 모름(미상)
        { label: '3기', status: 'planned', completedCount: 0, runs: [] },
        { label: 'OAD', status: 'planned', completedCount: 0, runs: [] },
      ],
      reviews: [['고친 가짜 후기', '가짜 메모', true]],
      owned: [
        ['episodes', 12, true, true],
        ['paper_book', 5, true, false],
        ['ebook', null, true, false],
        ['goods', 1, false, false],
      ],
      links: [['ott', '무삭제판', 'https://ott.example.test/x']],
      categories: 1,
    };
    expect(shape(before)).toEqual(expected);

    // ── 다른 사용자: 모든 경로에서 404 (목록은 빈 것) ──
    const ownedId = before.owned[0]!.id;
    const linkId = before.links[0]!.id;
    const other: Array<[string, string, unknown?]> = [
      ['GET', `/works/${work.id}`],
      ['PUT', `/works/${work.id}`, { titleKo: '남의 것' }],
      ['DELETE', `/works/${work.id}`],
      ['POST', `/works/${work.id}/entries`, { entryType: 'ova' }],
      ['PUT', `/entries/${s1!.id}`, { label: 'x' }],
      ['DELETE', `/entries/${s1!.id}`],
      ['POST', `/entries/${s1!.id}/next`, {}],
      ['POST', `/entries/${s1!.id}/status`, { status: 'planned' }],
      ['POST', `/entries/${s1!.id}/rewatch`, {}],
      ['POST', `/entries/${s1!.id}/undo`],
      ['POST', `/entries/${s1!.id}/runs`, { status: 'completed' }],
      ['PUT', `/runs/${run1Id}`, { lastEpisode: 1 }],
      ['DELETE', `/runs/${run1Id}`],
      ['POST', `/works/${work.id}/reviews`, { body: 'x' }],
      ['PUT', `/reviews/${review.json.data!.id}`, { body: 'x' }],
      ['DELETE', `/reviews/${review.json.data!.id}`],
      ['POST', `/works/${work.id}/owned`, { itemType: 'goods' }],
      ['PUT', `/owned/${ownedId}`, { quantity: 0 }],
      ['DELETE', `/owned/${ownedId}`],
      ['POST', `/works/${work.id}/links`, { linkType: 'wiki', url: 'https://x.example.test' }],
      ['PUT', `/links/${linkId}`, { label: 'x' }],
      ['DELETE', `/links/${linkId}`],
      ['GET', `/works/${work.id}/poster`],
      ['DELETE', `/works/${work.id}/poster`],
      ['PUT', `/categories/${top.id}`, { name: '남의 분류' }],
      ['DELETE', `/categories/${top.id}`],
    ];
    for (const [method, url, body] of other) {
      const r = await s.call(method, url, body, OTHER);
      expect(r.status, `${method} ${url}`).toBe(404);
    }
    expect((await s.raw('POST', `/works/${work.id}/poster`, PNG, OTHER)).status).toBe(404);
    expect((await s.call<unknown[]>('GET', '/works', undefined, OTHER)).json.data).toEqual([]);
    // ID 모양이 아니면 500 이 아니라 404
    expect((await s.call('GET', '/works/not-a-uuid')).status).toBe(404);
    expect((await s.call('POST', '/entries/1/next', {})).status).toBe(404);
    // 아무것도 바뀌지 않았음
    expect(shape((await s.call<Work>('GET', `/works/${work.id}`)).json.data!)).toEqual(expected);

    // 검색 (띄어쓰기·대소문자 무시, 별칭)
    for (const q of ['가짜시험애니', 'fake TEST', 'テストアニメ', '가 시 애']) {
      const r = await s.call<{ id: string }[]>('GET', `/works?q=${encodeURIComponent(q)}`);
      expect(r.json.data!.map((w) => w.id), q).toEqual([work.id]);
    }

    // ── 도서 표지: 올리기·바꾸기·빼기, 그림만, 남의 도서는 404. 포스터와 같은 저장소 종류 ──
    interface Book { id: string; title: string; coverVersion: string | null; totalVolumes: number | null; userEditedAt: string | null }
    const none = Buffer.alloc(0);
    const addBook = async (body: unknown) => (await s.call<Book>('POST', '/books', body)).json.data!;
    const bookOf = async (id: string) => (await s.call<Book[]>('GET', '/books')).json.data!.find((b) => b.id === id)!;
    const coverRef = async (id: string) => (await db.query<{ cover_ref: string | null }>('SELECT cover_ref FROM media_books WHERE id = $1', [id]))[0]!.cover_ref;
    const manga = await addBook({ workId: work.id, title: '가짜 원작 만화', totalVolumes: 12, ownedPaper: 5 });
    const alone = await addBook({ title: '애니 없는 가짜 책' });
    expect([manga.coverVersion, (await s.raw('GET', `/books/${manga.id}/cover`, none)).status]).toEqual([null, 404]);
    expect((await s.raw('POST', `/books/${manga.id}/cover`, Buffer.from('<svg onload="alert(1)"/>'))).status).toBe(400);
    expect((await s.raw('POST', `/books/${manga.id}/cover`, none)).status).toBe(400);
    // 크기 한도는 HTTP 로 보내지 않고 본다 — 큰 전송을 같은 프로세스에서 주고받으면 Node 가 가끔 멈춘다
    const { putImage } = (await import(path.join(REPO, 'modules', 'media', 'backend', 'file-store.ts'))) as { putImage(files: StorageService, data: Buffer, name: string): Promise<string> };
    await expect(putImage(s.storage, Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]), 'big.png')).rejects.toMatchObject({ status: 413 });
    expect(await coverRef(manga.id)).toBeNull();
    for (const id of [manga.id, alone.id]) expect((await s.raw('POST', `/books/${id}/cover`, PNG)).status).toBe(200);
    const firstCover = (await coverRef(manga.id))!;
    expect((await db.query<{ module: string; kind: string }>('SELECT module, kind FROM storage_files WHERE ref = $1', [firstCover]))[0]).toMatchObject({ module: 'media', kind: 'poster' });
    const shown = await s.raw('GET', `/books/${manga.id}/cover`, none);
    expect([shown.status, shown.headers.get('content-type'), shown.headers.get('x-content-type-options'), shown.body.equals(PNG)]).toEqual([200, 'image/png', 'nosniff', true]);
    // 작품 상세와 도서 목록 양쪽에, 표지만 바꾼 것은 "고친 도서"로 치지 않음
    const withCover = await bookOf(manga.id);
    expect([withCover.coverVersion !== null, withCover.userEditedAt]).toEqual([true, manga.userEditedAt]);
    expect((await s.call<{ books: Book[] }>('GET', `/works/${work.id}`)).json.data!.books.map((b) => b.coverVersion)).toEqual([withCover.coverVersion]);
    // 바꾸면 앞 파일은 지움, 도서 내용을 고쳐도 표지는 그대로
    const second = Buffer.concat([PNG, Buffer.from('2')]);
    await s.raw('POST', `/books/${manga.id}/cover`, second);
    await expect(s.storage.read(firstCover)).rejects.toThrow();
    await s.call('PUT', `/books/${manga.id}`, { totalVolumes: 13 });
    expect((await s.raw('GET', `/books/${manga.id}/cover`, none)).body.equals(second)).toBe(true);
    expect((await bookOf(manga.id)).coverVersion).not.toBe(withCover.coverVersion);
    for (const [method, body] of [['GET', none], ['POST', PNG], ['DELETE', none]] as const) {
      expect((await s.raw(method, `/books/${manga.id}/cover`, body, OTHER)).status, method).toBe(404);
    }
    // 빼기: 파일도 지움. 도서를 지울 때도
    const secondCover = (await coverRef(manga.id))!;
    expect((await s.call<Book>('DELETE', `/books/${manga.id}/cover`)).json.data).toMatchObject({ coverVersion: null, totalVolumes: 13 });
    await expect(s.storage.read(secondCover)).rejects.toThrow();
    const aloneCover = (await coverRef(alone.id))!;
    expect((await s.call('DELETE', `/books/${alone.id}`)).status).toBe(200);
    await expect(s.storage.read(aloneCover)).rejects.toThrow();
    // 작품을 지워도(아래) 도서와 표지는 남는지 보려고 하나 둔다
    await s.raw('POST', `/books/${manga.id}/cover`, PNG);

    // ── 다시 띄우기 (새 라우터·저장소 인스턴스, 같은 DB·데이터 폴더) → 그대로 ──
    await s.close();
    s = await startServer(db, dataRoot);
    const after = (await s.call<Work>('GET', `/works/${work.id}`)).json.data!;
    expect(shape(after)).toEqual(expected);
    expect((await s.raw('GET', `/works/${work.id}/poster`, Buffer.alloc(0))).body.equals(PNG)).toBe(true);
    // 다시 띄운 뒤에도 마지막 기록 되돌리기가 이어짐 (2화 → 1화)
    const undo2 = await s.call<{ entry: Entry }>('POST', `/entries/${s1!.id}/undo`);
    expect(undo2.json.data!.entry.runs.map((r) => r.lastEpisode)).toEqual([12, 1]);

    // ── 회차를 지워 하나도 안 남으면 어떤 상태였든 "예정"으로, 남아 있으면 그대로 ──
    const runWork = (await s.call<Work>('POST', '/works', { kind: 'series', titleKo: '회차 지우기 시험', entries: [{ entryType: 'season', seqNumber: 1, label: '1기' }] })).json.data!;
    const eid = runWork.entries[0]!.id;
    const setTo = async (status: string) => (await s.call<{ entry: Entry }>('POST', `/entries/${eid}/status`, { status })).json.data!.entry;
    const drop = async (e: Entry, i = 0) => (await s.call<Entry>('DELETE', `/runs/${e.runs[i]!.id}`)).json.data!;
    const planned = { status: 'planned', runs: [], completedCount: 0, lastAction: null };
    for (const steps of [['watching'], ['completed'], ['watching', 'on_hold'], ['completed', 'waiting_sequel'], ['completed', 'planned']]) {
      let e: Entry | null = null;
      for (const status of steps) e = await setTo(status);
      expect(e!.runs, steps.join()).toHaveLength(1);
      expect(await drop(e!), steps.join()).toMatchObject(planned);
    }
    // 회차를 직접 넣을 때 상태가 따라가는 것과 짝이 맞음
    const added = (await s.call<Entry>('POST', `/entries/${eid}/runs`, { status: 'completed' })).json.data!;
    expect(added.status).toBe('completed');
    expect(await drop(added)).toMatchObject(planned);
    // 둘 중 하나만 지우면 그대로, 남의 회차는 못 지움
    await setTo('completed');
    const twice = (await s.call<{ entry: Entry }>('POST', `/entries/${eid}/rewatch`, {})).json.data!.entry;
    expect((await s.call('DELETE', `/runs/${twice.runs[1]!.id}`, undefined, OTHER)).status).toBe(404);
    const one = await drop(twice);
    expect([one.status, one.runs.map((r) => r.runNumber)]).toEqual(['watching', [2]]);
    // 그 뒤 "다시 보기"를 되돌리면 회차가 없으므로 완료가 아니라 예정
    expect((await s.call<{ entry: Entry }>('POST', `/entries/${eid}/undo`)).json.data!.entry).toMatchObject({ status: 'planned', runs: [] });
    // 새 회차는 1회차부터
    expect((await s.call<{ entry: Entry }>('POST', `/entries/${eid}/next`, {})).json.data!.entry).toMatchObject({ status: 'watching', runs: [{ runNumber: 1, lastEpisode: 1 }] });

    // 시작 화수: 5화부터 → 첫 +1화가 5화, 본 기록보다 뒤로는 거절(기록 그대로), 이상한 값은 400
    await s.call('POST', `/entries/${eid}/undo`);
    const from = (await s.call<{ entry: Entry }>('POST', `/entries/${eid}/status`, { status: 'watching', startEpisode: 5 })).json.data!.entry;
    expect(from.runs).toMatchObject([{ startEpisode: 5, lastEpisode: 0 }]);
    expect((await s.call<{ entry: Entry }>('POST', `/entries/${eid}/next`, {})).json.data!.entry.runs).toMatchObject([{ startEpisode: 5, lastEpisode: 5 }]);
    const runUrl = `/runs/${from.runs[0]!.id}`;
    expect((await s.call('PUT', runUrl, { startEpisode: 6 })).status).toBe(409);
    expect((await s.call('PUT', runUrl, { startEpisode: -1 })).status).toBe(400);
    expect((await s.call('PUT', runUrl, { startEpisode: 2 }, OTHER)).status).toBe(404);
    expect((await s.call<Entry>('PUT', runUrl, { memo: '메모' })).json.data!.runs).toMatchObject([{ startEpisode: 5, lastEpisode: 5 }]);
    expect((await s.call<Entry>('PUT', runUrl, { startEpisode: 1 })).json.data!.runs).toMatchObject([{ startEpisode: null, lastEpisode: 5 }]);

    // 작품을 지우면 포스터 파일도 저장소에서 지움
    expect((await s.call('DELETE', `/works/${work.id}`)).status).toBe(200);
    expect(await db.query('SELECT id FROM media_entries WHERE work_id = $1', [work.id])).toEqual([]);
    await expect(s.storage.read(ref)).rejects.toThrow();
    expect((await s.raw('GET', `/books/${manga.id}/cover`, none)).body.equals(PNG)).toBe(true);
  } finally {
    await s.close();
  }
}

describe('미디어 기록 — 재시청·후속작 대기·보유 보존, 다음 화·되돌리기, 사용자 분리', () => {
  it('정렬: SQLite 와 PostgreSQL 이 같은 순서', async () => {
    const { SqliteProvider } = await import('@fieldstack/core');
    const lite = new SqliteProvider({ connectionString: path.join(tmpRoot, 'sort.db') });
    await lite.connect();
    const pg = await createTestPg();
    const db = pgliteProvider(pg);
    await db.connect();
    const servers: Server[] = [];
    try {
      const orders: Record<string, string[]>[] = [];
      for (const [i, d] of [lite, db].entries()) {
        await migrate(d);
        const s = await startServer(d, path.join(tmpRoot, `sort-${i}`));
        servers.push(s);
        const titles = ['나비 10기', 'Zebra', '가짜', 'apple', 'ニセ', 'あか', '「나비」 2기', '86', '★'];
        const ids: string[] = [];
        for (const title of titles) {
          ids.push((await s.call<{ id: string }>('POST', '/works', { kind: 'series', titleKo: title, tags: title === 'Zebra' ? [] : ['t'] })).json.data!.id);
          await s.call('POST', '/books', { title });
        }
        // 순서를 정해 두려고 시각을 직접 적음, 연도는 연결한 정보에서
        for (const [n, id] of ids.entries()) {
          const at = `2026-01-0${n + 1}T00:00:00.000Z`;
          await d.query('UPDATE media_works SET created_at = $1, updated_at = $2 WHERE id = $3', [at, `2026-02-0${9 - n}T00:00:00.000Z`, id]);
          if (n < 3) {
            await d.query(
              `INSERT INTO media_work_info (id, user_id, work_id, provider, external_kind, external_id, lang, title, genres, release_date, fetched_at, created_at)
               VALUES ($1, $2, $1, 'wikidata', 'tv', $3, 'ko', 't', '[]', $4, $5, $5)`,
              [id, USER, `Q${n + 1}`, ['2001-05-01', '2020', '1999-01'][n], at],
            );
          }
        }
        const list = async (url: string) => (await s.call<{ titleKo?: string; title?: string }[]>('GET', url)).json.data!.map((x) => x.titleKo ?? x.title!);
        const got: Record<string, string[]> = {};
        for (const sort of ['updated', 'title', 'title_desc', 'added', 'added_old', 'year', 'year_old']) got[sort] = await list(`/works?sort=${sort}`);
        got['default'] = await list('/works');
        got['filtered'] = await list('/works?sort=title&tag=t&q=%EB%82%98%EB%B9%84');
        for (const sort of ['title', 'title_desc']) got[`book ${sort}`] = await list(`/books?sort=${sort}`);
        expect((await s.call('GET', '/works?sort=random')).status).toBe(400);
        expect((await s.call('GET', '/books?sort=year')).status).toBe(400);
        orders.push(got);
      }
      const byTitle = ['가짜', '「나비」 2기', '나비 10기', 'apple', 'Zebra', 'あか', 'ニセ', '86', '★'];
      expect(orders[0]).toMatchObject({
        title: byTitle,
        title_desc: [...byTitle].reverse(),
        'book title': byTitle,
        'book title_desc': [...byTitle].reverse(),
        added: ['★', '86', '「나비」 2기', 'あか', 'ニセ', 'apple', '가짜', 'Zebra', '나비 10기'],
        updated: ['나비 10기', 'Zebra', '가짜', 'apple', 'ニセ', 'あか', '「나비」 2기', '86', '★'],
        filtered: ['「나비」 2기', '나비 10기'],
      });
      expect(orders[0]!['default']).toEqual(orders[0]!['updated']);
      expect(orders[0]!['added_old']).toEqual([...orders[0]!['added']!].reverse());
      expect(orders[0]!['year']!.slice(0, 3)).toEqual(['Zebra', '나비 10기', '가짜']);
      expect(orders[0]!['year_old']!.slice(0, 3)).toEqual(['가짜', '나비 10기', 'Zebra']); // 연도를 모르면 맨 뒤
      expect(orders[1]).toEqual(orders[0]);
    } finally {
      for (const s of servers) await s.close();
      await lite.disconnect();
      await pg.close();
    }
  }, 60_000);

  it('SQLite', async () => {
    const { SqliteProvider } = await import('@fieldstack/core');
    const root = path.join(tmpRoot, 'sqlite');
    fs.mkdirSync(root, { recursive: true });
    const db = new SqliteProvider({ connectionString: path.join(root, 'fs.db') });
    await db.connect();
    try {
      await migrate(db);
      await scenario(db, root);
    } finally {
      await db.disconnect();
    }
  }, 60_000);

  it('PostgreSQL (PGlite)', async () => {
    const pg = await createTestPg();
    const db = pgliteProvider(pg);
    await db.connect();
    try {
      await migrate(db);
      await scenario(db, path.join(tmpRoot, 'pglite'));
    } finally {
      await pg.close();
    }
  }, 60_000);

  it.skipIf(!TEST_POSTGRES_URL)('PostgreSQL (실제 서버, TEST_POSTGRES_URL)', async () => {
    const { PostgresProvider } = await import('@fieldstack/core');
    // 시험마다 새 DB 를 만들고 끝나면 지운다 (주어진 DB 의 기존 표는 건드리지 않음)
    const admin = new PostgresProvider({ connectionString: TEST_POSTGRES_URL ?? '' });
    await admin.connect();
    const name = `fs_step15_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(TEST_POSTGRES_URL ?? '');
    url.pathname = `/${name}`;
    const db = new PostgresProvider({ connectionString: url.toString() });
    await db.connect();
    try {
      await migrate(db);
      await scenario(db, path.join(tmpRoot, 'pg'));
      const v = await db.query<{ v: string }>("SELECT current_setting('server_version') AS v");
      console.log(`[media-flow] 실제 PostgreSQL ${v[0]?.v} 에서 통과`);
    } finally {
      await db.disconnect();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.disconnect();
    }
  }, 120_000);
});
