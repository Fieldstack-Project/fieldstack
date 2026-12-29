import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { SecretBox } from '../integrations/secret-box';
import { IntegrationService } from '../integrations/service';
import { StorageService } from '../storage/service';
import { FAKE_MAL_KEY, FAKE_TMDB_KEY, installFakeInfo, type FakeInfo } from '../test-support/fake-info-providers';
import { listenLocal } from '../test-support/listen';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';

// ── 작품 더하기를 검색부터 ───────────────────────────────────────────
// 공급자는 가짜, 나머지는 진짜. 키 없음 → 별칭 → 후보와 "이미 있음" → 내 목록을 받은 원제로 찾기 → 후기와 함께 저장.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-add-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

interface Candidate { provider: string; kind: string; format: string | null; externalId: string; workId: string | null }
interface Found { candidates: Candidate[]; problems: { provider: string; code: string }[]; held: string | null }
interface Entry { entryType: string; label: string; totalEpisodes: number | null }
interface Work { id: string; titleJa: string | null; entries: Entry[]; reviews: { body: string | null; entryId: string | null }[] }

let fake: FakeInfo;
beforeEach(() => void (fake = installFakeInfo()));
afterEach(() => fake.restore());

async function migrate(db: DbProvider): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', path.join(__dirname, '..', 'migrations', 'core')).run();
  await new FileMigrationRunner(db, 'media', path.join(REPO, 'modules', 'media', 'backend', 'migrations')).run();
  for (const [id, email] of [[USER, 'u@example.test'], [OTHER, 'o@example.test']] as const) {
    await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [id, email, 'x']);
  }
}

async function scenario(db: DbProvider, dataRoot: string): Promise<void> {
  const box = new SecretBox({ env: {}, keyFile: path.join(dataRoot, 'secret.key') });
  const storage = new StorageService(db, box, { localRoot: path.join(dataRoot, 'uploads') });
  await storage.init();
  const integrations = new IntegrationService(db, box);
  const services = { db, jwtManager: { verifyAccessToken: async (token: string) => ({ userId: token, email: 'x@example.test' }) }, storage, integrations };
  const mod = (await import(path.join(REPO, 'modules', 'media', 'backend', 'index.ts'))) as { createRouter(s: unknown): express.Router; shutdown(s: unknown): void };
  const { MediaService } = (await import(path.join(REPO, 'modules', 'media', 'backend', 'service.ts'))) as {
    MediaService: new (db: DbProvider) => { listWorks(userId: string, filter: { q: string }): Promise<{ id: string }[]> };
  };
  const app = express();
  app.use(express.json());
  app.use('/api/media', mod.createRouter(services));
  const server = http.createServer(app);
  const base = `http://127.0.0.1:${await listenLocal(server)}/api/media`;
  const call = async <T = unknown>(method: string, url: string, body?: unknown, user = USER) => {
    const res = await fetch(base + url, { method, headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = (await res.json()) as { data?: T; code?: string; error?: string };
    return { status: res.status, code: json.code, error: json.error, data: json.data as T };
  };
  const add = async (query: string, over: { force?: boolean; user?: string } = {}) =>
    (await call<Found>('POST', '/info/search-new', { query, lang: 'ko', force: over.force }, over.user)).data;
  const create = async (body: Record<string, unknown>, user = USER) => (await call<Work>('POST', '/works', { kind: 'series', ...body }, user)).data;
  const listed = async (q: string, user = USER) => (await call<Work[]>('GET', `/works?q=${encodeURIComponent(q)}`, undefined, user)).data.map((w) => w.id);
  const owned = (f: Found) => f.candidates.map((c) => [c.provider, c.externalId, c.format, c.workId]);
  const link = (id: string, provider: string, kind: string, externalId: string) => call('PUT', `/works/${id}/info`, { provider, kind, externalId, lang: 'ko' });

  try {
    const star = await create({ titleKo: '가짜 별의 노래', aliases: ['가별', 'ㄱㅂㄴ'] });

    // ── 키가 하나도 없으면 밖으로 아무것도 보내지 않음 ──
    expect(await add('가짜 별의 노래')).toEqual({ candidates: [], problems: [], held: 'off' });
    expect(fake.requests).toEqual([]);
    await integrations.setKey('tmdb', FAKE_TMDB_KEY);
    await integrations.setKey('mal', FAKE_MAL_KEY);

    // ── 별칭: 내 목록에서는 찾고, 밖으로는 눌러야만 ──
    expect(await listed('가별')).toEqual([star.id]);
    expect(await add(' 가 별 ')).toEqual({ candidates: [], problems: [], held: 'alias' });
    expect(fake.requests).toEqual([]);
    expect((await add('가별', { force: true })).held).toBe(null);
    expect(fake.requests.length).toBeGreaterThan(0);
    // 다른 사람의 별칭과는 상관없고, 별칭이면서 다른 작품의 제목이면 그냥 찾음
    expect((await add('가별', { user: OTHER })).held).toBe(null);
    await create({ titleKo: '바다', aliases: ['산'] });
    await create({ titleKo: '산' });
    expect((await add('산')).held).toBe(null);

    // ── 후보: 종류까지, 화수를 받는 추가 요청은 없음 ──
    fake.requests.length = 0;
    expect(owned(await add('가짜 별의 노래'))).toEqual([['tmdb', '1001', 'tv', null], ['tmdb', '1003', 'tv', null], ['mal', '5001', 'tv', null]]);
    expect(fake.requests.filter((r) => /\/3\/tv\//.test(r))).toEqual([]);
    fake.titles.push({ kind: 'tv', ko: '', en: 'Fake Extra Disc', ja: 'ニセ特典', date: '2020-01-01', episodes: 2, anime: true, poster: false, mal: 5900, malType: 'ova' });
    expect(owned(await add('Fake Extra Disc'))).toEqual([['mal', '5900', 'ova', null]]);

    // ── 이미 있음: 같은 번호에 연결한 내 작품 (다른 사람에게는 아님) ──
    expect((await link(star.id, 'tmdb', 'tv', '1001')).status).toBe(200);
    expect(owned(await add('가짜 별의 노래'))).toEqual([['tmdb', '1001', 'tv', star.id], ['tmdb', '1003', 'tv', null], ['mal', '5001', 'tv', null]]);
    expect((await add('가짜 별의 노래', { user: OTHER })).candidates.every((c) => c.workId === null)).toBe(true);
    // 다른 공급자의 번호로 연결했어도 Wikidata 가 같은 작품이라고 하면
    const sea = await create({ kind: 'movie', titleKo: '바다 영화' });
    await link(sea.id, 'mal', 'movie', '5002');
    expect((await add('가짜 바다의 여름')).candidates.map((c) => [c.provider, c.format, c.workId])).toEqual([['tmdb', 'movie', sea.id], ['mal', 'movie', sea.id]]);

    // ── 내 목록은 받은 원제로도 찾음 — 적은 값은 그대로, 밖으로 내보내는 목록(media.library)에는 쓰지 않음 ──
    expect((await call<Work>('GET', `/works/${star.id}`)).data.titleJa).toBe(null);
    expect(await listed('ニセ星')).toEqual([star.id]);
    expect(await listed('ニセ星', OTHER)).toEqual([]);
    expect(await new MediaService(db).listWorks(USER, { q: 'ニセ星' })).toEqual([]);

    // ── 고른 후보로 만들고 후기까지 한 번에. 받은 화수는 적은 값에 넣지 않음 ──
    const made = await create({ titleEn: 'Fake Extra Disc', entries: [{ entryType: 'ova', label: 'OVA' }], review: '좋았다' });
    expect(made.reviews).toMatchObject([{ body: '좋았다', entryId: null }]);
    await link(made.id, 'mal', 'tv', '5900');
    expect((await call<Work>('GET', `/works/${made.id}`)).data.entries).toMatchObject([{ entryType: 'ova', label: 'OVA', totalEpisodes: null }]);
    expect(owned(await add('Fake Extra Disc'))).toEqual([['mal', '5900', 'ova', made.id]]);
    expect((await create({ titleKo: '후기 없이', review: '' })).reviews).toEqual([]);

    // ── 전체 화수 미리 채우기: 방영이 끝난 시즌 하나만 ──
    const show = (n: number, over: Partial<FakeInfo['titles'][number]>) =>
      fake.titles.push({ kind: 'tv', ko: `화수 ${n}`, en: `Count ${n}`, ja: `話数${n}`, date: '2020-01-01', seasons: 1, episodes: 12, anime: true, poster: false, ...over });
    show(1, { tmdb: 7001, airing: 'ended' });
    show(2, { tmdb: 7002, airing: 'ongoing' });
    show(3, { tmdb: 7003 }); // 상태를 모름
    show(4, { tmdb: 7004, airing: 'ended', seasons: 3, episodes: 36 }); // 어느 시즌인지 모름
    show(5, { tmdb: 7005, airing: 'canceled' });
    show(6, { mal: 7006, airing: 'ended', episodes: 13 });
    show(7, { mal: 7007, airing: 'ongoing' });
    show(8, { mal: 7008, airing: 'ended', episodes: undefined }); // 화수를 모름
    show(9, { mal: 7009, tmdb: 7009, kind: 'movie', airing: 'ended', episodes: undefined });
    const final = async (provider: string, externalId: string, kind = 'tv') =>
      (await call<{ episodes: number | null }>('POST', '/info/final-episodes', { provider, kind, externalId, lang: 'ko' })).data.episodes;
    expect(await Promise.all(['7001', '7002', '7003', '7004', '7005'].map((id) => final('tmdb', id)))).toEqual([12, null, null, null, null]);
    expect(await Promise.all(['7006', '7007', '7008'].map((id) => final('mal', id)))).toEqual([13, null, null]);
    fake.requests.length = 0;
    expect([await final('tmdb', '7009', 'movie'), await final('mal', '7009', 'movie'), await final('wikidata', 'Q9001')]).toEqual([null, null, null]);
    expect(fake.requests).toEqual([]);
    expect(await final('mal', '7009')).toBe(null); // MAL 이 극장판이라고 하면
    expect((await call('POST', '/info/final-episodes', { provider: 'tmdb', kind: 'tv', externalId: '../1' })).status).toBe(400);

    // ── 저장한 화수는 사용자가 적은 값: 공급자의 화수가 바뀌어 다시 받아도, 보관 기한이 지나 지워져도 그대로 ──
    const kept = await create({ titleKo: '화수 1', entries: [{ entryType: 'season', seqNumber: 1, label: '1기', totalEpisodes: 12 }] });
    await link(kept.id, 'tmdb', 'tv', '7001');
    fake.titles.find((x) => x.tmdb === 7001)!.episodes = 99;
    const after = async () => (await call<Work & { info: { episodes: number | null } | null }>('GET', `/works/${kept.id}`)).data;
    expect((await call('POST', `/works/${kept.id}/info/refresh`)).status).toBe(200);
    expect([(await after()).info?.episodes, (await after()).entries[0]!.totalEpisodes]).toEqual([99, 12]);
    fake.fail.push({ match: 'api.themoviedb.org', status: 500 });
    const { InfoService } = (await import(path.join(REPO, 'modules', 'media', 'backend', 'info', 'service.ts'))) as {
      InfoService: new (db: DbProvider, files: StorageService, integrations: IntegrationService, now: () => Date) => { maintain(): Promise<{ expired: number }> };
    };
    expect((await new InfoService(db, storage, integrations, () => new Date(Date.now() + 200 * 86_400_000)).maintain()).expired).toBeGreaterThan(0);
    expect([(await after()).info?.episodes ?? null, (await after()).entries[0]!.totalEpisodes]).toEqual([null, 12]);
    fake.fail.length = 0;

    // ── 한 곳이 답하지 못해도 나머지는 보임 ──
    fake.fail.push({ match: 'api.themoviedb.org', status: 500 });
    const partial = await add('가짜 바다의 여름');
    expect(partial.problems.map((p) => p.provider)).toEqual(['tmdb']);
    expect(partial.candidates.length).toBeGreaterThan(0);
    expect((await call('POST', '/info/search-new', { query: '  ', lang: 'ko' })).status).toBe(400);
  } finally {
    mod.shutdown(services);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

describe('작품 더하기를 검색부터', () => {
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
    const admin = new PostgresProvider({ connectionString: TEST_POSTGRES_URL ?? '' });
    await admin.connect();
    const name = `fs_media_add_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(TEST_POSTGRES_URL ?? '');
    url.pathname = `/${name}`;
    const db = new PostgresProvider({ connectionString: url.toString() });
    await db.connect();
    try {
      await migrate(db);
      await scenario(db, path.join(tmpRoot, 'pg'));
    } finally {
      await db.disconnect();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.disconnect();
    }
  }, 120_000);
});
