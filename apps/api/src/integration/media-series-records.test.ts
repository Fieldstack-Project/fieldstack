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
import { FAKE_FRANCHISE, FAKE_MAL_KEY, FAKE_TMDB_KEY, installFakeInfo, type FakeInfo } from '../test-support/fake-info-providers';
import { listenLocal } from '../test-support/listen';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';

// ── TV 와 극장판이 섞인 시리즈 구성, 시청 기록과 잇기 ─────────────────────────────
// 공급자는 가짜(이어진 모양은 실제 Wikidata 와 같게), 나머지는 진짜.
// 극장판까지 모으기 → 저절로 잇기 → 기록 추가 → 직접 잇기·풀기 → 다시 받기 → 작품 더하기·빼기 → 보관 기한 → 연결 끊기.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];
const DAY = 86_400_000;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-records-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

interface Item { id: string; type: string; title: string; year: number | null; episodes: number | null; seasonNumber: number | null; posterVersion: string | null; links: { provider: string }[]; entryIds: string[]; added: boolean }
interface Series { fetchedAt: string | null; items: Item[]; keys: string[]; problems: { provider: string }[] }
interface Entry { id: string; entryType: string; seqNumber: number | null; title: string | null; status: string; totalEpisodes: number | null; runs: { lastEpisode: number | null; status: string }[]; series: { episodes: number | null; byUser: boolean } | null }
interface Work { id: string; entries: Entry[] }

let fake: FakeInfo;
beforeEach(() => {
  fake = installFakeInfo();
  fake.titles.push(...structuredClone(FAKE_FRANCHISE));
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
  const series = async (id: string) => (await call<Series>('GET', `/works/${id}/series`)).data;
  const receive = async (id: string) => (await call<Series>('POST', `/works/${id}/series`)).data;
  const work = async (id: string) => (await call<Work>('GET', `/works/${id}`)).data;
  const link = (id: string, externalId: string) => call('PUT', `/works/${id}/info`, { provider: 'tmdb', kind: 'tv', externalId, lang: 'ko' });
  const at = (days: number) => new InfoService(db, storage, integrations, () => new Date(Date.now() + days * DAY));
  const names = (s: Series) => s.items.map((i) => i.title);
  const card = (s: Series, title: string) => s.items.find((i) => i.title.includes(title))!;
  const pairOf = async (id: string, title: string) => card(await series(id), title).entryIds;

  const SEASONS = ['시즌 1', '시즌 2', '시즌 3'];
  const MOVIES = ['극장판 노을 합주부 ~어서 오세요 합주부에~', '극장판 노을 합주부 ~닿았으면 하는 멜로디~', '리라와 파랑새', '극장판 노을 합주부 ~약속의 피날레~'];
  const ORDERED = ['시즌 1', MOVIES[0], '시즌 2', MOVIES[1], MOVIES[2], MOVIES[3], '시즌 3', '스페셜'];

  try {
    await integrations.setKey('tmdb', FAKE_TMDB_KEY);
    // 1·2기는 적혀 있고, 극장판 하나는 부제만, OVA 는 시리즈 구성에 없는 것
    const show = (
      await call<Work>('POST', '/works', {
        kind: 'series',
        titleKo: '노을 합주부',
        entries: [
          { entryType: 'season', seqNumber: 1, label: '1기', status: 'completed' },
          { entryType: 'season', seqNumber: 2, label: '2기', status: 'watching' },
          { entryType: 'movie', label: '극장판', title: '약속의 피날레' },
          { entryType: 'movie', label: '극장판' },
          { entryType: 'ova', label: 'OVA' },
        ],
      })
    ).data;
    const [s1, s2, finale, vague, ova] = show.entries.map((e) => e.id) as [string, string, string, string, string];
    await link(show.id, '3101');

    // ── TMDB 의 TV 에 연결해도 극장판까지 (MyAnimeList 키가 없어도) ──
    fake.requests.length = 0;
    const s = await receive(show.id);
    expect(names(s)).toEqual(ORDERED);
    expect(s.items.map((i) => i.seasonNumber)).toEqual([1, null, 2, null, null, null, 3, null]);
    expect(s.items.filter((i) => i.type === 'movie').every((i) => i.posterVersion !== null)).toBe(true);
    const count = (host: string) => fake.requests.filter((r) => r.startsWith(host)).length;
    // TV 하나 + 첫 극장판과 그 컬렉션 + 컬렉션에 없는 극장판. 제목은 보내지 않음
    expect([count('api.themoviedb.org'), count('api.myanimelist.net')]).toEqual([4, 0]);
    expect(count('www.wikidata.org')).toBeLessThanOrEqual(8);
    expect(fake.requests.filter((r) => /[가-힣]|Sunset/.test(r))).toEqual([]);

    // ── MyAnimeList 까지 켜도 같은 카드에 묶임 (날짜가 하루 달라도 화수가 같으면) ──
    await integrations.setKey('mal', FAKE_MAL_KEY);
    fake.requests.length = 0;
    const both = await receive(show.id);
    expect(names(both)).toEqual(ORDERED);
    expect(both.items.slice(0, 7).every((i) => i.links.length === 3)).toBe(true);
    expect(count('api.myanimelist.net')).toBe(7);

    // ── 확실한 것만 저절로 이음 ──
    expect(card(both, '시즌 1').entryIds).toEqual([s1]);
    expect(card(both, '시즌 2').entryIds).toEqual([s2]);
    expect(card(both, '피날레').entryIds).toEqual([finale]);
    expect(both.items.flatMap((i) => i.entryIds)).toHaveLength(3); // 이름뿐인 극장판·OVA 는 고르게 둠
    let w = await work(show.id);
    expect(w.entries.map((e) => e.series)).toEqual([{ episodes: 13, byUser: false }, { episodes: 13, byUser: false }, { episodes: null, byUser: false }, null, null]);
    expect(w.entries.map((e) => [e.status, e.totalEpisodes])).toEqual([['completed', null], ['watching', null], ['planned', null], ['planned', null], ['planned', null]]);

    // ── 받은 전체 회차까지 봐도 상태는 저절로 바뀌지 않음, 더 볼 수도 있음 ──
    for (let i = 0; i < 13; i++) await call('POST', `/entries/${s2}/next`, {});
    w = await work(show.id);
    expect(w.entries[1]).toMatchObject({ status: 'watching', totalEpisodes: null, runs: [{ lastEpisode: 13, status: 'watching' }] });
    // 목록에도 함께 (카드의 "5/13")
    expect((await call<Work[]>('GET', '/works')).data[0]!.entries[1]!.series).toEqual({ episodes: 13, byUser: false });

    // ── 기록 추가: 만들면서 바로 이음 ──
    const s3 = (await call<Entry>('POST', `/works/${show.id}/entries`, { entryType: 'season', seqNumber: 3, label: '3기', seriesItemId: card(await series(show.id), '시즌 3').id })).data;
    expect(s3).toMatchObject({ status: 'planned', totalEpisodes: null, series: { episodes: 13, byUser: true } });
    expect(await pairOf(show.id, '시즌 3')).toEqual([s3.id]);
    const before = (await work(show.id)).entries.length;
    expect((await call('POST', `/works/${show.id}/entries`, { entryType: 'movie', seriesItemId: OTHER })).status).toBe(404); // 없는 카드면 만들지도 않음
    expect((await work(show.id)).entries.length).toBe(before);

    // ── 직접 잇기·풀기. 푼 것은 다시 받아도 저절로 잇지 않음 ──
    const pair = (entryId: string, itemId: string | null, user = USER) => call<Series>('PUT', `/works/${show.id}/series/pair`, { entryId, itemId }, user);
    expect(card((await pair(vague, card(await series(show.id), '멜로디').id)).data, '멜로디').entryIds).toEqual([vague]);
    expect(card((await pair(s1, null)).data, '시즌 1').entryIds).toEqual([]);
    expect((await receive(show.id)).items.flatMap((i) => i.entryIds).sort()).toEqual([s2, s3.id, finale, vague].sort());
    expect((await pair(s1, OTHER)).status).toBe(404);
    expect((await pair(s1, null, OTHER)).status).toBe(404);
    expect((await pair(OTHER, card(await series(show.id), '시즌 1').id)).status).toBe(404);
    await pair(s1, card(await series(show.id), '시즌 1').id);
    // 한 시즌을 둘로 나눠 적었으면 전체 회차를 각각에 쓰지 않음
    await pair(ova, card(await series(show.id), '시즌 1').id);
    expect((await work(show.id)).entries.filter((e) => [s1, ova].includes(e.id)).map((e) => e.series)).toEqual([{ episodes: null, byUser: true }, { episodes: null, byUser: true }]);
    await pair(ova, null);
    expect((await work(show.id)).entries[0]!.series).toEqual({ episodes: 13, byUser: true });

    // ── 저절로 이은 항목의 번호를 고치면 다시 봄, 사용자가 이은 것은 그대로 ──
    await call('PUT', `/entries/${s2}`, { seqNumber: 9 });
    expect(await pairOf(show.id, '시즌 2')).toEqual([]);
    await call('PUT', `/entries/${s2}`, { seqNumber: 2 });
    expect(await pairOf(show.id, '시즌 2')).toEqual([s2]);
    await call('PUT', `/entries/${s1}`, { label: '첫 시즌' });
    expect(await pairOf(show.id, '시즌 1')).toEqual([s1]);

    // ── 다시 받아 회차가 바뀌어도 짝은 그대로, 전체 회차만 따라감 ──
    fake.titles.find((x) => x.tmdb === 3101)!.seasonList![3]!.episodes = 14;
    fake.titles.find((x) => x.mal === 6103)!.episodes = 14;
    await receive(show.id);
    w = await work(show.id);
    expect(w.entries.find((e) => e.id === s3.id)!.series).toEqual({ episodes: 14, byUser: true });
    // TMDB 가 답하지 않는 동안에도 (앞서 받은 것), Wikidata 만 안 될 때도 극장판이 사라지지 않음
    fake.fail = [{ match: 'www.wikidata.org', status: 500 }];
    expect(names(await receive(show.id))).toEqual(ORDERED);
    fake.fail = [{ match: 'api.themoviedb.org', status: 500 }];
    expect((await receive(show.id)).items.flatMap((i) => i.entryIds)).toHaveLength(5);
    fake.fail = [];

    // ── 저절로 못 찾은 작품 더하기: 두 번은 안 됨, 다시 받아도 남음, 빼면 짝도 풀림 ──
    const addTo = (body: unknown, user = USER) => call<Series>('POST', `/works/${show.id}/series/added`, body, user);
    const concert = { provider: 'tmdb', kind: 'movie', externalId: '3115' };
    // 이미 든 번호: 연결한 작품 자신, 한 카드로 묶인 다른 공급자의 번호까지 — 화면이 "추가됨"으로 보인다
    const inSeries = (await series(show.id)).keys;
    expect(inSeries).toEqual(expect.arrayContaining(['tmdb:tv:3101', 'tmdb:movie:3113', 'mal:6113']));
    expect(inSeries.filter((k) => ['tmdb:movie:3115', 'tmdb:tv:3190'].includes(k))).toEqual([]);
    fake.requests.length = 0;
    const more = await addTo(concert);
    expect(more.status).toBe(201);
    expect(more.data.keys).toContain('tmdb:movie:3115');
    expect(card(more.data, '연주회')).toMatchObject({ added: true, type: 'movie', year: 2023, seasonNumber: null });
    expect(more.data.items.filter((i) => i.added)).toHaveLength(1);
    expect(fake.requests).toEqual(['api.themoviedb.org /3/movie/3115', 'image.tmdb.org /t/p/w342/fake3115.png']); // 요청 하나와 포스터
    expect(await addTo(concert)).toMatchObject({ status: 409, code: 'SERIES_EXISTS' });
    expect(await addTo({ provider: 'tmdb', kind: 'tv', externalId: '3101' })).toMatchObject({ status: 409, code: 'SERIES_EXISTS' }); // 자기 자신
    expect(await addTo({ provider: 'mal', kind: 'movie', externalId: '6113' })).toMatchObject({ status: 409, code: 'SERIES_EXISTS' }); // 이미 묶인 번호
    expect((await addTo({ provider: 'tmdb', kind: 'movie', externalId: '999999' })).code).toBe('INFO_NOT_FOUND');
    expect((await addTo({ provider: 'wikidata', kind: 'movie', externalId: 'Q1' })).status).toBe(400);
    expect((await addTo(concert, OTHER)).status).toBe(404);
    const extra = (await call<Entry>('POST', `/works/${show.id}/entries`, { entryType: 'movie', title: '특별 연주회', seriesItemId: card(more.data, '연주회').id })).data;
    // 이어서 더하다 실패하면 앞서 더한 것은 그대로, 실패한 것은 들어가지 않고, 다시 하면 됨
    fake.fail = [{ match: '/3/tv/3190', status: 500 }];
    expect((await addTo({ provider: 'tmdb', kind: 'tv', externalId: '3190' })).code).toBe('INFO_UNAVAILABLE');
    expect((await series(show.id)).keys.sort()).toEqual([...more.data.keys].sort());
    fake.fail = [];
    // 옛 TV 시리즈는 저절로는 안 나오지만 더할 수는 있음
    expect(names((await addTo({ provider: 'tmdb', kind: 'tv', externalId: '3190' })).data)[0]).toBe('노을 합주부 (옛 시리즈)');
    const again = await receive(show.id);
    expect(again.items.filter((i) => i.added).map((i) => i.title)).toEqual(['노을 합주부 (옛 시리즈)', '노을 합주부 특별 연주회']);
    expect(card(again, '연주회').entryIds).toEqual([extra.id]);
    expect((await call('DELETE', `/works/${show.id}/series/added/${card(again, '시즌 1').id}`)).status).toBe(404); // 더한 것만 뺄 수 있음
    await call('DELETE', `/works/${show.id}/series/added/${card(again, '옛 시리즈').id}`);
    const less = (await call<Series>('DELETE', `/works/${show.id}/series/added/${card(await series(show.id), '연주회').id}`)).data;
    expect(names(less)).toEqual(ORDERED);
    expect((await work(show.id)).entries.find((e) => e.id === extra.id)).toMatchObject({ title: '특별 연주회', series: null }); // 기록은 남음
    await addTo(concert);

    // ── 보관 기한이 지나면 받은 값(전체 회차)은 지우고 짝·더한 작품의 번호는 남김 → 다시 받으면 이어짐 ──
    await integrations.update('tmdb', { paused: true });
    await integrations.update('mal', { paused: true });
    await at(185).maintain();
    expect((await db.query("SELECT id FROM media_series_items WHERE provider = 'tmdb'")).length).toBe(0);
    expect((await db.query("SELECT entry_id FROM media_series_pairs WHERE episodes IS NOT NULL")).length).toBe(0);
    await integrations.update('tmdb', { paused: false });
    await integrations.update('mal', { paused: false });
    await call('POST', `/works/${show.id}/info/refresh`);
    const back = await receive(show.id);
    expect(names(back)).toContain('노을 합주부 특별 연주회');
    expect(SEASONS.map((x) => card(back, x).entryIds)).toEqual([[s1], [s2], [s3.id]]);

    // ── 연결을 끊거나 바꾸면 짝은 풀리고 시청 기록은 그대로 ──
    const kept = (await work(show.id)).entries.map(({ series: _series, ...e }) => e);
    await call('DELETE', `/works/${show.id}/info`);
    w = await work(show.id);
    expect(w.entries.every((e) => e.series === null)).toBe(true);
    expect(w.entries.map(({ series: _series, ...e }) => e)).toEqual(kept);
    for (const t of ['media_series_pairs', 'media_series_added', 'media_series_items', 'media_series']) expect(await db.query(`SELECT work_id FROM ${t}`)).toEqual([]);

    // ── 항목이나 작품을 지워도 남는 줄이 없음 ──
    await link(show.id, '3101');
    await receive(show.id);
    expect((await db.query('SELECT entry_id FROM media_series_pairs')).length).toBeGreaterThan(2);
    await call('DELETE', `/entries/${s1}`);
    expect(await pairOf(show.id, '시즌 1')).toEqual([]);
    await call('DELETE', `/works/${show.id}`);
    expect(await db.query('SELECT entry_id FROM media_series_pairs')).toEqual([]);
    expect((await db.query("SELECT ref FROM storage_files WHERE kind = 'poster'")).length).toBe(0);
  } finally {
    mod.shutdown(services);
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe('미디어 기록 — 시리즈 구성과 시청 기록 잇기 (가짜 공급자)', () => {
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
    const name = `fs_media_records_${Date.now().toString(36)}`;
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
