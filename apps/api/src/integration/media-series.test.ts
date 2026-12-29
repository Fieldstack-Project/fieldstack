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
import { FAKE_MAL_KEY, FAKE_TMDB_KEY, installFakeInfo, type FakeInfo, type FakeTitle } from '../test-support/fake-info-providers';
import { listenLocal } from '../test-support/listen';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';

// ── 시리즈 구성과 원작 도서 후보 ────────────────────────────────────────
// 공급자는 가짜, 연동 관리·저장소·DB·HTTP 는 진짜. 받기 → 묶어 보이기 → 내 기록으로 가는 링크 → 일부 실패 → 보관 기한 → 지우기.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];
const DAY = 86_400_000;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-series-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

interface Item { id: string; type: string; relation: string | null; current: boolean; title: string; originalTitle: string | null; year: number | null; episodes: number | null; posterVersion: string | null; links: { provider: string; url: string }[]; workId: string | null }
interface Series { fetchedAt: string | null; items: Item[]; providers: string[]; problems: { provider: string; code: string }[] }
interface Book { id: string; title: string; originalTitle: string | null; author: string | null; artist: string | null; originId: string | null }

const base = { en: '', anime: true, poster: true } as const;
/** 시즌 둘짜리 시리즈 + 외전·총집편·극장판 + Wikidata 에만 있는 신작 */
const TITLES: FakeTitle[] = [
  {
    ...base, kind: 'tv', ko: '은하 우체부', en: 'Galaxy Postman', ja: '銀河の郵便屋', date: '2020-04-01', seasons: 2, episodes: 12, tmdb: 3001, mal: 6001, wikidata: 'Q3001', series: 'Q3000', basedOn: ['Q9900'],
    seasonList: [
      { n: 0, ko: '스페셜', en: 'Specials', date: '2019-12-01', episodes: 2 },
      { n: 1, ko: '시즌 1', en: 'Season 1', date: '2020-04-01', episodes: 12 },
      { n: 2, ko: '시즌 2', en: 'Season 2', date: '2022-04-01', episodes: 24 },
    ],
    related: [[6002, 'sequel'], [6004, 'side_story'], [6098, 'character']],
  },
  { ...base, kind: 'tv', ko: '은하 우체부 2기', en: 'Galaxy Postman 2', ja: '銀河の郵便屋2', date: '2022-04-01', episodes: 12, mal: 6002, wikidata: 'Q3002', series: 'Q3000', follows: 'Q3001', related: [[6001, 'prequel'], [6003, 'sequel'], [6005, 'summary']] },
  { ...base, kind: 'movie', ko: '극장판 은하 우체부', en: 'Galaxy Postman Movie', ja: '劇場版 銀河の郵便屋', date: '2023-07-01', mal: 6003, tmdb: 3002, wikidata: 'Q3003', series: 'Q3000', collection: 77, related: [[6002, 'prequel']] },
  { ...base, kind: 'movie', ko: '극장판 은하 우체부 둘째 편지', en: 'Galaxy Postman Movie 2', ja: '劇場版 銀河の郵便屋 二通目', date: '2024-07-01', tmdb: 3003, collection: 77 },
  { ...base, kind: 'tv', ko: '', en: 'Galaxy Postman OVA', ja: '銀河の郵便屋 OVA', date: '2021-01-01', episodes: 1, malType: 'ova', mal: 6004, poster: false },
  { ...base, kind: 'tv', ko: '은하 우체부 신작', en: 'Galaxy Postman New', ja: '銀河の郵便屋 新作', date: '2027', wikidata: 'Q3006', series: 'Q3000' },
];

let fake: FakeInfo;
beforeEach(() => {
  fake = installFakeInfo();
  fake.titles.push(...structuredClone(TITLES));
});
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
  const { InfoService } = (await import(path.join(REPO, 'modules', 'media', 'backend', 'info', 'service.ts'))) as {
    InfoService: new (db: DbProvider, files: StorageService, integrations: IntegrationService, now?: () => Date) => { maintain(): Promise<unknown>; listPosterRefs(): Promise<string[]> };
  };
  const app = express();
  app.use(express.json());
  app.use('/api/media', mod.createRouter(services));
  const server = http.createServer(app);
  const root = `http://127.0.0.1:${await listenLocal(server)}/api/media`;
  const call = async <T = unknown>(method: string, url: string, body?: unknown, user = USER) => {
    const res = await fetch(root + url, { method, headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = (await res.json()) as { data?: T; code?: string };
    return { status: res.status, code: json.code, data: json.data as T };
  };
  const status = async (url: string, user = USER) => (await fetch(root + url, { headers: { authorization: `Bearer ${user}` } })).status;
  const create = async (titleKo: string, kind = 'series') => (await call<{ id: string }>('POST', '/works', { kind, titleKo })).data.id;
  const link = (id: string, provider: string, kind: string, externalId: string) => call('PUT', `/works/${id}/info`, { provider, kind, externalId, lang: 'ko' });
  const at = (days: number) => new InfoService(db, storage, integrations, () => new Date(Date.now() + days * DAY));
  const files = async () => (await db.query("SELECT ref FROM storage_files WHERE kind = 'poster'")).length;
  const brief = (s: Series) => s.items.map((i) => [i.type, i.title, i.year, i.episodes, i.relation]);

  try {
    await integrations.setKey('tmdb', FAKE_TMDB_KEY);
    await integrations.setKey('mal', FAKE_MAL_KEY);
    const show = await create('은하 우체부');
    expect((await call('GET', `/works/${show}/series`)).status).toBe(404); // 연결 전
    expect((await call('GET', `/works/${show}/origins`)).status).toBe(404);
    await link(show, 'tmdb', 'tv', '3001');
    expect((await call<Series>('GET', `/works/${show}/series`)).data).toMatchObject({ fetchedAt: null, items: [], providers: [], problems: [] });

    // ── 세 곳에서 받아 확실한 것만 묶음 ──
    fake.requests.length = 0;
    const s = (await call<Series>('POST', `/works/${show}/series`)).data;
    expect(s.problems).toEqual([]);
    expect(brief(s)).toEqual([
      ['season', '시즌 1', 2020, 12, null], // TMDB + MAL + Wikidata
      ['ova', 'Galaxy Postman OVA', 2021, 1, 'side_story'],
      ['season', '시즌 2', 2022, 24, null],
      ['tv', '은하 우체부 2기', 2022, 12, 'sequel'], // 화수가 달라 시즌 2와 묶지 않음, 한국어 제목은 Wikidata
      ['movie', '극장판 은하 우체부', 2023, null, 'sequel'],
      ['movie', '극장판 은하 우체부 둘째 편지', 2024, null, null], // Wikidata 가 알려 준 극장판의 TMDB 컬렉션에만
      ['other', '은하 우체부 신작', 2027, null, null], // Wikidata 에만
      ['other', 'Gone 6005', null, null, 'summary'], // MAL 이 답하지 않아 목록에서 본 이름만
      ['special', '스페셜', 2019, 2, null],
    ]);
    expect(s.items[0]!.links.map((l) => l.provider)).toEqual(['tmdb', 'mal', 'wikidata']);
    expect(s.items[0]!.links[0]!.url).toBe('https://www.themoviedb.org/tv/3001/season/1');
    expect(s.items.some((i) => i.current || i.workId)).toBe(false);
    expect(s.providers.sort()).toEqual(['mal', 'tmdb', 'wikidata']);
    // 번호만 보냄 — 제목은 보내지 않음, MAL 은 작품마다 한 번
    expect(fake.requests.filter((r) => /[가-힣]|Galaxy/.test(r))).toEqual([]);
    expect(fake.requests.filter((r) => r.startsWith('api.myanimelist.net')).length).toBe(5);
    // GET 은 받아 둔 것 그대로, 밖으로 나가지 않음
    fake.requests.length = 0;
    expect((await call<Series>('GET', `/works/${show}/series`)).data.items).toEqual(s.items);
    expect(fake.requests).toEqual([]);

    // ── 포스터는 서버에서, 다른 사용자는 못 봄 ──
    const poster = `/works/${show}/series/${s.items[0]!.id}/poster`;
    expect(s.items.map((i) => i.posterVersion !== null)).toEqual([true, false, true, true, true, true, false, false, false]);
    expect([await status(poster), await status(poster, OTHER), await status(`/works/${show}/series/${s.items[1]!.id}/poster`), await status(`/works/${show}/series/x/poster`)]).toEqual([200, 404, 404, 404]);
    expect((await call('GET', `/works/${show}/series`, undefined, OTHER)).status).toBe(404);
    expect((await call('POST', `/works/${show}/series`, {}, OTHER)).status).toBe(404);
    expect(await files()).toBe(1 + (await db.query('SELECT id FROM media_series_items WHERE poster_ref IS NOT NULL')).length);
    expect((await at(0).listPosterRefs()).length).toBe(await files());

    // ── 내가 따로 기록한 작품으로 가는 링크 — 하나로 정해질 때만 ──
    const movie = await create('극장판', 'movie');
    await link(movie, 'mal', 'movie', '6003');
    const linked = async () => (await call<Series>('GET', `/works/${show}/series`)).data.items.map((i) => i.workId);
    expect(await linked()).toEqual([null, null, null, null, movie, null, null, null, null]);
    const twin = await create('극장판 (다시 적음)', 'movie');
    await link(twin, 'tmdb', 'movie', '3002'); // Wikidata 가 이어 준 같은 작품
    expect((await linked()).filter(Boolean)).toEqual([]);
    await call('DELETE', `/works/${twin}`);

    // ── MAL·영화에서 시작: 자기 자신 표시, 전편·속편은 날짜로, 영화는 컬렉션 ──
    const m = (await call<Series>('POST', `/works/${movie}/series`)).data;
    expect(m.items.filter((i) => i.current).map((i) => i.title)).toEqual(['극장판 은하 우체부']);
    expect(m.items.find((i) => i.current)!.links.map((l) => l.provider)).toEqual(['tmdb', 'mal', 'wikidata']);
    expect(brief(m)).toContainEqual(['movie', '극장판 은하 우체부 둘째 편지', 2024, null, null]);
    expect(brief(m).filter((x) => x[4] === 'prequel').map((x) => x[1])).toEqual(['은하 우체부', '은하 우체부 2기']);
    expect((await call('GET', `/works/${show}`)).data).toMatchObject({ titleKo: '은하 우체부', entries: [{ label: '1기', status: 'planned', totalEpisodes: null }] }); // 내 기록은 그대로

    // ── 한 곳이 실패하면 그곳의 앞서 받은 것을 그대로 ──
    fake.fail = [{ match: 'api.myanimelist.net', status: 500 }];
    const part = (await call<Series>('POST', `/works/${show}/series`)).data;
    expect(part.problems).toEqual([expect.objectContaining({ provider: 'mal', code: 'INFO_UNAVAILABLE' })]);
    expect(brief(part)).toEqual(brief(s));
    // Wikidata 가 답하지 않으면 이어 주는 번호를 모르므로 MAL 은 그대로 둠
    fake.fail = [{ match: 'www.wikidata.org', status: 500 }];
    expect(brief((await call<Series>('POST', `/works/${show}/series`)).data)).toEqual(brief(s));
    fake.fail = [];

    // ── 보관 기한: MAL 30일, TMDB 5개월마다 다시, 6개월이 지나면 지움 ──
    fake.requests.length = 0;
    await at(20).maintain();
    expect(fake.requests).toEqual([]);
    fake.titles.find((t) => t.mal === 6004)!.en = 'Galaxy Postman OVA (renamed)';
    await at(40).maintain();
    expect(fake.requests.some((r) => r.includes('/season') || r.includes('image.tmdb.org'))).toBe(false);
    expect(brief((await call<Series>('GET', `/works/${show}/series`)).data)[1]![1]).toBe('Galaxy Postman OVA (renamed)');
    // MAL 에서 없어지면 그 줄은 지우고 나머지는 남음
    await integrations.update('tmdb', { paused: true });
    fake.titles = fake.titles.filter((t) => t.mal !== 6001);
    await at(80).maintain();
    expect((await db.query("SELECT id FROM media_series_items WHERE provider = 'mal' AND work_id = $1", [show])).length).toBe(0);
    expect((await call<Series>('GET', `/works/${show}/series`)).data.items.some((i) => i.type === 'season')).toBe(true);
    await at(185).maintain(); // TMDB 를 다시 못 받은 채 6개월
    expect((await db.query("SELECT id FROM media_series_items WHERE provider = 'tmdb'")).length).toBe(0);
    await integrations.update('tmdb', { paused: false });

    // ── 다른 작품으로 바꾸기·끊기·작품 지우기: 구성과 포스터 파일도 지움 ──
    fake.titles.push(structuredClone(TITLES[0]!));
    await call('POST', `/works/${show}/info/refresh`);
    await call('POST', `/works/${show}/series`);
    expect((await db.query('SELECT id FROM media_series_items WHERE work_id = $1', [show])).length).toBeGreaterThan(0);
    await link(show, 'tmdb', 'tv', '1001');
    expect((await call<Series>('GET', `/works/${show}/series`)).data.fetchedAt).toBeNull();
    await call('POST', `/works/${show}/series`);
    await call('DELETE', `/works/${show}/info`);
    await call('DELETE', `/works/${movie}`);
    expect(await db.query('SELECT work_id FROM media_series')).toEqual([]);
    expect(await files()).toBe(0);

    // ── 원작 도서 후보: 책만, 작가 이름은 한국어가 있으면 한국어로. 저장하지 않음 ──
    await link(show, 'tmdb', 'tv', '1001');
    fake.requests.length = 0;
    const origins = await call('GET', `/works/${show}/origins`);
    expect(origins.data).toEqual([
      { originId: 'Q9900', titleKo: '가짜 만화', originalTitle: 'ニセ星の漫画', bookType: 'manga', authors: ['가짜 작가'], artists: ['ニセ絵師'], year: 2015 },
      { originId: 'Q9901', titleKo: null, originalTitle: 'ニセ星の小説', bookType: 'light_novel', authors: ['ニセ絵師'], artists: [], year: null },
    ]);
    expect(fake.requests.every((r) => r.startsWith('www.wikidata.org'))).toBe(true);
    expect((await call('GET', `/works/${show}/origins`, undefined, OTHER)).status).toBe(404);
    expect((await call<Book[]>('GET', '/books')).data).toEqual([]);
    const filled = { title: '내가 적은 제목', workId: show, originalTitle: 'ニセ星の漫画', author: '가짜 작가', artist: 'ニセ絵師', originId: 'Q9900' };
    const book = (await call<Book>('POST', '/books', filled)).data;
    expect(book).toMatchObject(filled);
    expect((await call<Book[]>('GET', `/books?q=${encodeURIComponent('にせ絵師')}`)).data.map((b) => b.id)).toEqual([book.id]); // 원제·작가로도 찾음
    expect((await call<Book>('PUT', `/books/${book.id}`, { ownedVolumes: 3 })).data).toMatchObject(filled); // 권수만 고치면 그대로
    expect((await call<Book>('PUT', `/books/${book.id}`, { author: '', originId: null })).data).toMatchObject({ author: null, originId: null, artist: 'ニセ絵師' });
    expect((await call('PUT', `/books/${book.id}`, { originId: 'P12' })).status).toBe(400);
    fake.fail = [{ match: 'www.wikidata.org', status: 500 }];
    expect(await call('GET', `/works/${show}/origins`)).toMatchObject({ status: 502, code: 'INFO_UNAVAILABLE' });
  } finally {
    mod.shutdown(services);
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe('미디어 기록 — 시리즈 구성·원작 도서 후보 (가짜 공급자)', () => {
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
    const name = `fs_media_series_${Date.now().toString(36)}`;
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
