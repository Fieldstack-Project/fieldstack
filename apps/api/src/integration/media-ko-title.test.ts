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
// 공급자는 가짜, 나머지는 진짜. TMDB 것이 먼저 → Wikidata 것 → 없으면 받은 제목 그대로. 적은 제목은 건드리지 않는다.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-ko-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

interface Candidate { provider: string; externalId: string; title: string; titleLocal: string | null; titleLocalFrom: string | null; originalTitle: string | null }
interface Found { candidates: Candidate[]; problems: { provider: string; code: string }[] }
interface Info { title: string | null; titleLocal: string | null; titleLocalFrom: string | null; originalTitle: string | null }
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
  const names = (list: Candidate[]) => list.filter((c) => c.provider === 'mal').map((c) => [c.externalId, c.titleLocal, c.titleLocalFrom]).sort();
  const find = async (query: string, lang = 'ko') => (await call<Found>('POST', '/info/search', { query, kinds: ['tv'], lang })).data;
  const work = async (id: string) => (await call<Work>('GET', `/works/${id}`)).data;
  const link = async (id: string, externalId: string) => {
    const res = await call<Info>('PUT', `/works/${id}/info`, { provider: 'mal', kind: 'tv', externalId, lang: 'ko' });
    expect(res.status).toBe(200);
    return [res.data.titleLocal, res.data.titleLocalFrom];
  };
  const wikidataRequests = () => fake.requests.filter((r) => r.startsWith('www.wikidata.org'));

  try {
    await integrations.setKey('tmdb', FAKE_TMDB_KEY);
    await integrations.setKey('mal', FAKE_MAL_KEY);
    const show = (over: Partial<FakeInfo['titles'][number]>) =>
      fake.titles.push({ kind: 'tv', ko: '', en: '', ja: '', date: '2020-04-01', seasons: 1, episodes: 12, anime: true, poster: false, ...over });
    // 등불 1: TMDB 와 Wikidata 에 서로 다른 한국어 제목
    show({ ko: '티엠디비 등불', en: 'The Lantern', ja: 'ランタン', tmdb: 8001 });
    show({ ko: '위키 등불', en: 'The Lantern', ja: 'ランタン', mal: 8101, wikidata: 'Q8101' });
    // 등불 2: TMDB 에서는 1기와 한 시리즈라 따로 없음. Wikidata 항목 둘 중 하나에만 한국어 이름
    show({ en: 'The Lantern 2nd Season', ja: 'ランタン 第2期', date: '2022-04-01', mal: 8102, wikidata: 'Q8102' });
    show({ ko: '위키 등불 2기', ja: 'ランタン2', date: '2022-04-01', mal: 8102, wikidata: 'Q8103' });
    // 등불 3: 어디에도 없음
    show({ en: 'The Lantern Extra', ja: 'ランタン 番外編', date: '2023-04-01', mal: 8104 });

    // ── 정보 찾기(누를 때): 후보 줄에 바로, 모르는 것은 번호를 묶어 한꺼번에 (이름 찾기 1 + 번호로 2) ──
    const expected = [['8101', '티엠디비 등불', 'tmdb'], ['8102', '위키 등불 2기', 'wikidata'], ['8104', null, null]];
    const found = await find('Lantern');
    expect(names(found.candidates)).toEqual(expected);
    expect(found.candidates.find((c) => c.externalId === '8104')).toMatchObject({ title: 'The Lantern Extra', originalTitle: 'ランタン 番外編' });
    expect(wikidataRequests()).toHaveLength(3);
    // 영어 화면에는 한국어 제목을 보태지 않음
    expect(names((await find('Lantern', 'en')).candidates).every((x) => x[1] === null)).toBe(true);
    // 번호로 찾는 것이 실패해도 후보는 그대로
    fake.fail = [{ match: 'haswbstatement', status: 500 }];
    const partial = await find('Lantern');
    expect([partial.problems, names(partial.candidates)]).toEqual([[], [['8101', '티엠디비 등불', 'tmdb'], ['8102', null, null], ['8104', null, null]]]);
    fake.fail = [];

    // ── 작품 더하기(적는 동안): 추가 요청 없이 함께 받은 것으로만, 나머지는 고른 뒤에 ──
    fake.requests.length = 0;
    const typed = (await call<Found>('POST', '/info/search-new', { query: 'Lantern', lang: 'ko' })).data;
    expect(names(typed.candidates)).toEqual([['8101', '티엠디비 등불', 'tmdb'], ['8102', null, null], ['8104', null, null]]);
    expect(wikidataRequests()).toHaveLength(1);
    const picked = async (externalId: string, provider = 'mal') => {
      const { data } = await call<Info>('POST', '/info/korean-title', { provider, kind: 'tv', externalId, lang: 'ko' });
      return [data.titleLocal, data.titleLocalFrom];
    };
    expect([await picked('8101'), await picked('8102'), await picked('8104'), await picked('8001', 'tmdb')]).toEqual([['티엠디비 등불', 'tmdb'], ['위키 등불 2기', 'wikidata'], [null, null], [null, null]]);
    expect(await db.query('SELECT id FROM media_work_info')).toEqual([]);

    // ── 연결: 같은 순서로. 적은 제목·별칭은 그대로 ──
    const mine = (await call<Work>('POST', '/works', { kind: 'series', titleKo: '내가 지은 제목', titleEn: 'My Title', aliases: ['내 별칭'] })).data;
    const untouched = { titleKo: '내가 지은 제목', titleJa: null, titleEn: 'My Title', aliases: ['내 별칭'], updatedAt: mine.updatedAt };
    expect(await link(mine.id, '8102')).toEqual(['위키 등불 2기', 'wikidata']);
    expect(await work(mine.id)).toMatchObject(untouched);
    expect(await link(mine.id, '8104')).toEqual([null, null]);
    expect((await work(mine.id)).info).toMatchObject({ title: 'The Lantern Extra', originalTitle: 'ランタン 番外編' });
    fake.requests.length = 0;
    expect(await link(mine.id, '8101')).toEqual(['티엠디비 등불', 'tmdb']);
    expect(wikidataRequests()).toEqual([]);
    expect(await work(mine.id)).toMatchObject(untouched);

    // ── TMDB 를 못 쓰면 Wikidata, 둘 다 못 쓰면 없이 연결 ──
    fake.fail = [{ match: 'api.themoviedb.org', status: 500 }];
    expect(await link(mine.id, '8101')).toEqual(['위키 등불', 'wikidata']);
    fake.fail = [];
    await integrations.update('tmdb', { paused: true });
    expect(await link(mine.id, '8101')).toEqual(['위키 등불', 'wikidata']);
    await integrations.update('wikidata', { paused: true });
    expect(await link(mine.id, '8101')).toEqual([null, null]);
    for (const id of ['tmdb', 'wikidata']) await integrations.update(id, { paused: false });

    // ── 보관 기한: 30일마다 함께 다시 받고, MyAnimeList 를 오래 못 받으면 TMDB 제목만 6개월 뒤 지움 ──
    expect(await link(mine.id, '8101')).toEqual(['티엠디비 등불', 'tmdb']);
    fake.titles.find((x) => x.tmdb === 8001)!.ko = '새 등불';
    expect(await maintainAt(31)).toMatchObject({ refreshed: 1, expired: 0 });
    expect((await work(mine.id)).info).toMatchObject({ titleLocal: '새 등불', titleLocalFrom: 'tmdb' });
    fake.fail = [{ match: 'api.myanimelist.net', status: 500 }];
    await maintainAt(31 + 170);
    expect((await work(mine.id)).info).toMatchObject({ titleLocal: '새 등불' });
    await maintainAt(31 + 190);
    expect((await work(mine.id)).info).toMatchObject({ title: 'The Lantern', titleLocal: null, titleLocalFrom: null });
    expect(await work(mine.id)).toMatchObject(untouched);
  } finally {
    mod.shutdown(services);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

describe('MyAnimeList 작품의 한국어 제목', () => {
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
