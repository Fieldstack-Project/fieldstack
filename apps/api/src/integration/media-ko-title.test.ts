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

// ── MyAnimeList 작품의 한국어 제목 ─────────────────────────────────────
// 공급자는 가짜, 나머지는 진짜. Wikidata 에서 번호로 찾고 없으면 받은 제목 그대로. TMDB 는 거치지 않는다. 적은 제목은 건드리지 않는다.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-ko-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

interface Candidate { provider: string; externalId: string; title: string; titleLocal: string | null; originalTitle: string | null }
interface Found { candidates: Candidate[]; problems: { provider: string; code: string }[] }
interface Info { title: string | null; titleLocal: string | null; originalTitle: string | null }
interface Work { id: string; titleKo: string | null; titleJa: string | null; titleEn: string | null; aliases: string[]; updatedAt: string; info: Info | null }

let fake: FakeInfo;
beforeEach(() => void (fake = installFakeInfo()));
afterEach(() => fake.restore());

async function migrate(db: DbProvider): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', path.join(__dirname, '..', 'migrations', 'core')).run();
  await new FileMigrationRunner(db, 'media', path.join(REPO, 'modules', 'media', 'backend', 'migrations')).run();
  await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [USER, 'u@example.test', 'x']);
}

async function scenario(db: DbProvider, dataRoot: string): Promise<void> {
  const box = new SecretBox({ env: {}, keyFile: path.join(dataRoot, 'secret.key') });
  const storage = new StorageService(db, box, { localRoot: path.join(dataRoot, 'uploads') });
  await storage.init();
  const integrations = new IntegrationService(db, box);
  const services = { db, jwtManager: { verifyAccessToken: async (token: string) => ({ userId: token, email: 'x@example.test' }) }, storage, integrations };
  const mod = (await import(path.join(REPO, 'modules', 'media', 'backend', 'index.ts'))) as { createRouter(s: unknown): express.Router; shutdown(s: unknown): void };
  const { InfoService } = (await import(path.join(REPO, 'modules', 'media', 'backend', 'info', 'service.ts'))) as {
    InfoService: new (db: DbProvider, files: StorageService, integrations: IntegrationService, now: () => Date) => { maintain(): Promise<{ refreshed: number; expired: number }> };
  };
  const maintainAt = (days: number) => new InfoService(db, storage, integrations, () => new Date(Date.now() + days * 86_400_000)).maintain();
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
  const names = (list: Candidate[]) => list.filter((c) => c.provider === 'mal').map((c) => [c.externalId, c.titleLocal]).sort();
  const find = async (query: string, lang = 'ko') => (await call<Found>('POST', '/info/search', { query, kinds: ['tv'], lang })).data;
  const work = async (id: string) => (await call<Work>('GET', `/works/${id}`)).data;
  const link = async (id: string, externalId: string) => {
    const res = await call<Info>('PUT', `/works/${id}/info`, { provider: 'mal', kind: 'tv', externalId, lang: 'ko' });
    expect(res.status).toBe(200);
    return res.data.titleLocal;
  };
  const wikidataRequests = () => fake.requests.filter((r) => r.startsWith('www.wikidata.org'));

  try {
    // 등불 1: TMDB 와 Wikidata 에 서로 다른 한국어 제목. 등불 2: 항목 둘 중 하나에만 한국어 이름. 등불 3: 어디에도 없음
    const show = (over: Partial<FakeInfo['titles'][number]>) =>
      fake.titles.push({ kind: 'tv', ko: '', en: '', ja: '', date: '2020-04-01', seasons: 1, episodes: 12, anime: true, poster: false, ...over });
    show({ ko: '티엠디비 등불', en: 'The Lantern', ja: 'ランタン', tmdb: 8001 });
    show({ ko: '위키 등불', en: 'The Lantern', ja: 'ランタン', mal: 8101, wikidata: 'Q8101' });
    show({ en: 'The Lantern 2nd Season', ja: 'ランタン 第2期', date: '2022-04-01', mal: 8102, wikidata: 'Q8102' });
    show({ ko: '위키 등불 2기', ja: 'ランタン2', date: '2022-04-01', mal: 8102, wikidata: 'Q8103' });
    show({ en: 'The Lantern Extra', ja: 'ランタン 番外編', date: '2023-04-01', mal: 8104 });
    const status = async () => (await call<Record<string, unknown>>('GET', '/info/status')).data;
    const filled = [['8101', '위키 등불'], ['8102', '위키 등불 2기'], ['8104', null]];
    const plain = [['8101', null], ['8102', null], ['8104', null]];

    // 관리자 화면: 한국어 제목만 MyAnimeList 카드 안에 있고 Wikidata 작품 정보는 자기 카드. 저장된 값의 이름은 예전 그대로
    expect((await integrations.list()).map((x) => [x.id, x.within])).toEqual(expect.arrayContaining([['mal', null], ['wikidata', null], ['mal-korean-title', 'mal']]));

    // ── MyAnimeList 만 켬 (TMDB 키 없음, Wikidata 공급자 멈춤): 그래도 한국어 제목을 찾음 ──
    expect((await status())['malKorean']).toBe(false);
    await integrations.setKey('mal', FAKE_MAL_KEY);
    await integrations.update('wikidata', { paused: true });
    expect(await status()).toEqual({ tmdb: 'no_key', mal: 'ready', wikidata: 'blocked', malKorean: true });
    const found = await find('Lantern');
    expect([names(found.candidates), found.candidates.length, found.problems]).toEqual([filled, 3, []]);
    expect(found.candidates.find((c) => c.externalId === '8104')).toMatchObject({ title: 'The Lantern Extra', originalTitle: 'ランタン 番外編' });
    // 후보가 몇이든 번호를 묶어 요청 둘. 나가는 것은 번호뿐이고 제목은 나가지 않음
    expect(wikidataRequests()).toHaveLength(2);
    expect(wikidataRequests().filter((r) => /Lantern|ランタン/.test(decodeURIComponent(r)))).toEqual([]);
    expect(names((await find('Lantern', 'en')).candidates)).toEqual(plain); // 영어 화면에는 보태지 않음
    fake.fail = [{ match: 'www.wikidata.org', status: 500 }]; // 답하지 않아도 후보는 그대로
    const partial = await find('Lantern');
    expect([partial.problems, names(partial.candidates)]).toEqual([[], plain]);
    fake.fail = [];

    // ── 작품 더하기: 적는 동안은 묻지 않고, 고른 뒤에 ──
    fake.requests.length = 0;
    const typed = (await call<Found>('POST', '/info/search-new', { query: 'Lantern', lang: 'ko' })).data;
    expect([names(typed.candidates), wikidataRequests()]).toEqual([plain, []]);
    const picked = async (externalId: string, provider = 'mal') =>
      (await call<Info>('POST', '/info/korean-title', { provider, kind: 'tv', externalId, lang: 'ko' })).data.titleLocal;
    expect([await picked('8101'), await picked('8102'), await picked('8104'), await picked('8001', 'tmdb')]).toEqual(['위키 등불', '위키 등불 2기', null, null]);
    expect(await db.query('SELECT id FROM media_work_info')).toEqual([]);

    // ── 연결·다시 받기: 적은 제목·별칭은 그대로 ──
    const mine = (await call<Work>('POST', '/works', { kind: 'series', titleKo: '내가 지은 제목', titleEn: 'My Title', aliases: ['내 별칭'] })).data;
    const untouched = { titleKo: '내가 지은 제목', titleJa: null, titleEn: 'My Title', aliases: ['내 별칭'], updatedAt: mine.updatedAt };
    expect(await link(mine.id, '8104')).toBe(null);
    expect((await work(mine.id)).info).toMatchObject({ title: 'The Lantern Extra', originalTitle: 'ランタン 番外編' });
    expect(await link(mine.id, '8101')).toBe('위키 등불');
    fake.titles.find((x) => x.wikidata === 'Q8101')!.ko = '새 등불';
    expect(await maintainAt(31)).toMatchObject({ refreshed: 1, expired: 0 });
    expect((await work(mine.id)).info).toMatchObject({ titleLocal: '새 등불' });
    expect(await work(mine.id)).toMatchObject(untouched);

    // ── 스위치를 끄면 번호도 나가지 않음 ──
    await integrations.update('mal-korean-title', { paused: true });
    fake.requests.length = 0;
    expect((await status())['malKorean']).toBe(false);
    expect([names((await find('Lantern')).candidates), await picked('8101'), await link(mine.id, '8101')]).toEqual([plain, null, null]);
    expect(wikidataRequests()).toEqual([]);
    await integrations.update('mal-korean-title', { paused: false });

    // ── TMDB 도 켬: TMDB 결과는 TMDB 제목 그대로, MyAnimeList 는 여전히 Wikidata 것이고 원제를 TMDB 로 보내지 않음 ──
    await integrations.setKey('tmdb', FAKE_TMDB_KEY);
    fake.requests.length = 0;
    const both = (await find('Lantern')).candidates;
    expect(both.filter((c) => c.provider === 'tmdb').map((c) => [c.title, c.titleLocal])).toEqual([['티엠디비 등불', null]]);
    expect(names(both)).toEqual([['8101', '새 등불'], ...filled.slice(1)]);
    fake.requests.length = 0;
    expect([await picked('8101'), await link(mine.id, '8101')]).toEqual(['새 등불', '새 등불']);
    expect(fake.requests.filter((r) => r.startsWith('api.themoviedb.org'))).toEqual([]);

    // ── Wikidata 공급자도 켜면 함께 찾은 항목의 이름을 먼저 씀 ──
    await integrations.update('wikidata', { paused: false });
    expect(names((await find('Lantern')).candidates)).toEqual([['8101', '새 등불'], ...filled.slice(1)]);

    // ── 한국어 제목만 끄면 그것만 꺼짐: 작품 검색·원작·시리즈의 Wikidata 는 그대로 ──
    await integrations.update('mal-korean-title', { paused: true });
    expect(await status()).toMatchObject({ wikidata: 'ready', malKorean: false });
    const asks = async (fn: () => Promise<unknown>) => {
      fake.requests.length = 0;
      await fn();
      return wikidataRequests().length > 0;
    };
    expect(await asks(async () => expect(names((await find('Lantern')).candidates)).toEqual(plain))).toBe(true);
    expect(await asks(() => call('POST', '/info/search-new', { query: 'Lantern', lang: 'ko' }))).toBe(true);
    expect(await asks(async () => expect((await call('GET', `/works/${mine.id}/origins`)).status).toBe(200))).toBe(true);
    expect(await asks(async () => expect((await call('POST', `/works/${mine.id}/series`)).status).toBe(200))).toBe(true);
    expect(await asks(() => picked('8101'))).toBe(false);
  } finally {
    mod.shutdown(services);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

/** 012 까지 적용한 DB(시험 서버)에 013 을 이어서 적용 — TMDB 에서 온 제목만 지움 */
async function upgrade(db: DbProvider, dir: string): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  const all = path.join(REPO, 'modules', 'media', 'backend', 'migrations');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(all).filter((x) => x < '013')) fs.copyFileSync(path.join(all, f), path.join(dir, f));
  await new FileMigrationRunner(db, 'core', path.join(__dirname, '..', 'migrations', 'core')).run();
  await new FileMigrationRunner(db, 'media', dir).run();
  await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [USER, 'u@example.test', 'x']);
  const at = '2027-01-01T00:00:00.000Z';
  for (const [n, from] of [['1', 'tmdb'], ['2', 'wikidata']] as const) {
    const id = USER.replace(/.$/, n);
    await db.query("INSERT INTO media_works (id, user_id, kind, title_ko, search_key, aliases, tags, created_at, updated_at) VALUES ($1, $2, 'series', 't', 't', '[]', '[]', $3, $3)", [id, USER, at]);
    await db.query(
      `INSERT INTO media_work_info (id, user_id, work_id, provider, external_kind, external_id, lang, title, title_local, title_local_from, genres, fetched_at, created_at)
       VALUES ($1, $2, $1, 'mal', 'tv', $3, 'ko', 'T', $4, $4, '[]', $5, $5)`,
      [id, USER, n, from, at],
    );
  }
  await new FileMigrationRunner(db, 'media', all).run();
  const rows = await db.query<Record<string, unknown>>('SELECT * FROM media_work_info ORDER BY external_id');
  expect(rows.map((r) => [r['title'], r['title_local'], 'title_local_from' in r])).toEqual([['T', null, false], ['T', 'wikidata', false]]);
}

describe('MyAnimeList 작품의 한국어 제목', () => {
  it('012 를 이미 적용한 DB 에 이어서 적용 (마이그레이션 013)', async () => {
    const { SqliteProvider } = await import('@fieldstack/core');
    const lite = new SqliteProvider({ connectionString: path.join(tmpRoot, 'old.db') });
    await lite.connect();
    const pg = await createTestPg();
    const db = pgliteProvider(pg);
    await db.connect();
    try {
      await upgrade(lite, path.join(tmpRoot, 'old-lite'));
      await upgrade(db, path.join(tmpRoot, 'old-pg'));
    } finally {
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
    const admin = new PostgresProvider({ connectionString: TEST_POSTGRES_URL ?? '' });
    await admin.connect();
    const name = `fs_media_ko_${Date.now().toString(36)}`;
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
