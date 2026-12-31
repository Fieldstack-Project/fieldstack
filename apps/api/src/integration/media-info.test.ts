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
import { FAKE_MAL_KEY, FAKE_POSTER, FAKE_TMDB_KEY, installFakeInfo, type FakeInfo } from '../test-support/fake-info-providers';
import { listenLocal } from '../test-support/listen';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';

// ── 작품 정보 찾기·연결 ─────────────────────────────────────────────
// 공급자는 가짜(test-support/fake-info-providers.ts), 나머지(연동 관리·저장소·DB·HTTP)는 진짜.
// 키 없음 → 찾기 → 연결 → 다시 받기 → 끊기, 사용자가 적은 값·올린 포스터는 그대로, 약관의 보관 기한, 다른 사용자는 404.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];
const DAY = 86_400_000;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-info-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

interface Candidate { provider: string; kind: string; externalId: string; title: string; titleLocal: string | null; originalTitle: string; year: number; episodes: number | null; poster: string | null; isAnimation: boolean }
interface Service { id: number; name: string; logo: string | null }
interface RegionWatch { region: string; link: string | null; flatrate: Service[]; rent: Service[]; buy: Service[] }
interface Watch { fetchedAt: string; regions: RegionWatch[]; pending: string[] }
interface Info { provider: string; externalId: string; url: string; title: string | null; titleLocal: string | null; originalTitle: string | null; overview: string | null; releaseDate: string | null; seasons: number | null; episodes: number | null; genres: string[]; watch: Watch | null; hasPoster: boolean; expired: boolean }
interface Work { id: string; titleKo: string | null; titleJa: string | null; memo: string | null; hasPoster: boolean; posterSource: string | null; posterVersion: string | null; infoBrief: { provider: string; originalTitle: string | null; year: number | null; streaming: { region: string; first: boolean; services: Service[] } | null } | null; info: Info | null; updatedAt: string }
interface Search { candidates: Candidate[]; problems: { provider: string; code: string }[] }
interface InfoServiceLike { maintain(): Promise<{ refreshed: number; watched: number; expired: number }>; listPosterRefs(): Promise<string[]> }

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
  const { InfoService } = (await import(path.join(REPO, 'modules', 'media', 'backend', 'info', 'service.ts'))) as {
    InfoService: new (db: DbProvider, files: StorageService, integrations: IntegrationService, now?: () => Date) => InfoServiceLike;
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
  const binary = async (url: string) => {
    const res = await fetch(base + url, { headers: { authorization: `Bearer ${USER}` } });
    return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
  };
  const search = (query: string, kinds = ['tv', 'movie']) => call<Search>('POST', '/info/search', { query, kinds, lang: 'ko' });
  const work = async (id: string) => (await call<Work>('GET', `/works/${id}`)).data;
  const create = async (body: Record<string, unknown>) => (await call<Work>('POST', '/works', { kind: 'series', ...body })).data;
  const posterRef = async (id: string) => (await db.query<{ poster_ref: string | null }>('SELECT poster_ref FROM media_work_info WHERE work_id = $1', [id]))[0]?.poster_ref ?? null;
  const refsOf = async (kind: string) => (await db.query<{ ref: string }>('SELECT ref FROM storage_files WHERE kind = $1', [kind])).map((r) => r.ref);
  /** '구독 이름들 / 대여 / 구매' */
  const places = (i: Info | null, region = 'KR') => {
    const r = i?.watch?.regions.find((x) => x.region === region);
    return r ? [r.flatrate, r.rent, r.buy].map((l) => l.map((s) => s.name).join(',')).join(' / ') : null;
  };
  const korea = (i: Info) => i.watch!.regions[0]!;
  const at = (days: number) => new InfoService(db, storage, integrations, () => new Date(Date.now() + days * DAY));

  try {
    const star = await create({ titleKo: '가짜 별의 노래', memo: '내가 적은 메모' });

    // ── 키가 없으면 그 공급자는 꺼진 채로, 요청도 보내지 않음. Wikidata 만으로도 찾음 ──
    expect((await call('GET', '/info/status')).data).toEqual({ tmdb: 'no_key', mal: 'no_key', wikidata: 'ready' });
    const free = (await search('가짜 별의 노래')).data;
    expect(free.problems).toEqual([]);
    expect(free.candidates.map((c) => [c.provider, c.externalId, c.title, c.originalTitle, c.year, c.episodes])).toEqual([
      ['wikidata', 'Q9001', '가짜 별의 노래', 'ニセ星の歌', 2023, 24], // 만화(Q9900)는 빠짐
      ['wikidata', 'Q9002', '가짜 별의 노래 (애니메이션 1기)', 'ニセ星の歌 第1期', 2023, 12],
    ]);
    expect(fake.requests.every((r) => r.startsWith('www.wikidata.org'))).toBe(true);
    expect(await call('PUT', `/works/${star.id}/info`, { provider: 'tmdb', kind: 'tv', externalId: '1001' })).toMatchObject({ status: 503, code: 'INTEGRATION_KEY_MISSING' });

    // ── 틀린 키: 그 공급자만 문제로, 답·상태에 키가 나오지 않음 ──
    await integrations.setKey('tmdb', 'wrong-tmdb-key-000');
    await integrations.setKey('mal', 'wrong-mal-key-000');
    const wrong = await search('가짜 별의 노래');
    expect(wrong.data.problems.map((p) => [p.provider, p.code]).sort()).toEqual([['mal', 'INFO_KEY_INVALID'], ['tmdb', 'INFO_KEY_INVALID']]);
    expect(wrong.data.candidates.length).toBe(2); // Wikidata 후보는 그대로
    expect(JSON.stringify([wrong, await integrations.list()])).not.toContain('wrong-');
    await integrations.setKey('tmdb', FAKE_TMDB_KEY);
    await integrations.setKey('mal', FAKE_MAL_KEY);
    expect(await integrations.check('tmdb')).toEqual({ ok: true });
    expect(await integrations.check('mal')).toEqual({ ok: true });

    // ── 찾기: 애니가 먼저, MAL 은 한국어를 몰라도 원제·번호로, 같은 작품의 Wikidata 후보는 빠짐 ──
    const found = (await search('가짜 별의 노래')).data;
    expect(found.problems).toEqual([]);
    expect(found.candidates.map((c) => [c.provider, c.externalId, c.title, c.titleLocal, c.originalTitle, c.year, c.episodes])).toEqual([
      ['tmdb', '1001', '가짜 별의 노래', null, 'ニセ星の歌', 2023, 24],
      ['tmdb', '1003', '가짜 별의 노래', null, '가짜 별의 노래', 2019, 16], // 드라마
      ['mal', '5001', 'Song of Fake Stars Season 1', '가짜 별의 노래 (애니메이션 1기)', 'ニセ星の歌 第1期', 2023, 12],
    ]);
    expect(await search('  ')).toMatchObject({ status: 400 });
    // 후보의 작은 포스터는 서버를 거쳐서
    for (const c of [found.candidates[0]!, found.candidates[2]!]) {
      const thumb = await binary(`/info/thumb?provider=${c.provider}&poster=${encodeURIComponent(c.poster!)}`);
      expect([thumb.status, thumb.type, thumb.body.equals(FAKE_POSTER)]).toEqual([200, 'image/png', true]);
    }
    for (const bad of ['provider=tmdb&poster=..%2F..%2Fx.jpg', 'provider=mal&poster=images%2Fuseravatars%2F1.jpg', 'provider=wikidata&poster=a.jpg', 'provider=x&poster=a.jpg']) {
      expect((await binary(`/info/thumb?${bad}`)).status, bad).toBe(404);
    }

    // ── 연결: 받은 정보는 따로, 적은 값은 그대로 ──
    const linked = await call<Info>('PUT', `/works/${star.id}/info`, { provider: 'tmdb', kind: 'tv', externalId: '1001', lang: 'ko' });
    expect(linked.status).toBe(200);
    expect(linked.data).toMatchObject({
      provider: 'tmdb', url: 'https://www.themoviedb.org/tv/1001', title: '가짜 별의 노래', originalTitle: 'ニセ星の歌', releaseDate: '2023-04-08',
      seasons: 2, episodes: 24, genres: ['애니메이션'], hasPoster: true, expired: false,
    });
    let w = await work(star.id);
    expect(w).toMatchObject({ titleKo: '가짜 별의 노래', titleJa: null, memo: '내가 적은 메모', hasPoster: true, posterSource: 'info', updatedAt: star.updatedAt });
    expect((await binary(`/works/${star.id}/poster`)).body.equals(FAKE_POSTER)).toBe(true);
    const listed = (await call<Work[]>('GET', '/works')).data.find((x) => x.id === star.id)!;
    expect([listed.hasPoster, listed.posterVersion, listed.infoBrief]).toEqual([true, w.posterVersion, { provider: 'tmdb', originalTitle: 'ニセ星の歌', year: 2023, streaming: { region: 'KR', first: true, services: korea(linked.data).flatrate } }]);
    // 저장소: 포스터 종류로 들어가 이동·백업 대상이 된다
    const tmdbRef = (await posterRef(star.id))!;
    expect((await db.query<{ kind: string }>('SELECT kind FROM storage_files WHERE ref = $1', [tmdbRef]))[0]!.kind).toBe('poster');
    expect(await at(0).listPosterRefs()).toEqual([tmdbRef]);

    // ── 볼 수 있는 곳: 고른 나라(처음에는 한국·일본)만, 구독·대여·구매로 나눠 순서대로. 로고는 서버에 받아 둔 것 ──
    expect(places(linked.data)).toBe('가짜플릭스,Fakeving /  / Fake Store');
    expect(places(linked.data, 'JP')).toBe('ニセNEXT /  / ');
    expect(linked.data.watch).toMatchObject({ pending: [], regions: [{ region: 'KR' }, { region: 'JP' }] });
    expect(fake.requests.filter((r) => r.includes('/watch/providers'))).toHaveLength(1); // 나라가 늘어도 요청은 하나
    expect(korea(linked.data).link).toBe('https://www.themoviedb.org/tv/1001/watch?locale=KR');
    expect([...korea(linked.data).flatrate, ...korea(linked.data).buy].every((s) => s.logo !== null)).toBe(true);
    const logo = await binary('/info/logo/901');
    expect([logo.status, logo.type, logo.body.equals(FAKE_POSTER)]).toEqual([200, 'image/png', true]);
    for (const bad of ['905', '903', 'x', '0', '99999999999']) expect((await binary(`/info/logo/${bad}`)).status, bad).toBe(404);
    expect(await refsOf('service-logo')).toHaveLength(4);

    // ── 내가 올린 포스터가 먼저, 지우면 다시 받은 것이 보임 ──
    const mine = Buffer.concat([FAKE_POSTER, Buffer.from('mine')]);
    await fetch(`${base}/works/${star.id}/poster`, { method: 'POST', headers: { authorization: `Bearer ${USER}`, 'content-type': 'application/octet-stream' }, body: new Uint8Array(mine) });
    expect((await work(star.id)).posterSource).toBe('own');
    expect((await binary(`/works/${star.id}/poster`)).body.equals(mine)).toBe(true);
    await call('DELETE', `/works/${star.id}/poster`);
    expect((await work(star.id)).posterSource).toBe('info');

    // ── 다른 것으로 바꾸기: MAL (줄거리는 받지 않음, 한국어 제목은 Wikidata 에서). 앞 포스터 파일은 지움 ──
    const onMal = await call<Info>('PUT', `/works/${star.id}/info`, { provider: 'mal', kind: 'tv', externalId: '5001', lang: 'ko' });
    expect(onMal.data).toMatchObject({
      provider: 'mal', url: 'https://myanimelist.net/anime/5001', title: 'Song of Fake Stars Season 1', titleLocal: '가짜 별의 노래 (애니메이션 1기)',
      originalTitle: 'ニセ星の歌 第1期', overview: null, episodes: 12, hasPoster: true, watch: null,
    });
    expect((await call<Work[]>('GET', '/works')).data.find((x) => x.id === star.id)!.infoBrief!.streaming).toBeNull();
    await expect(storage.read(tmdbRef)).rejects.toThrow();
    expect(await db.query('SELECT id FROM media_work_info')).toHaveLength(1);

    // ── 다시 받기: 포스터를 못 받으면 앞의 것을 그대로 둔다. 새 연결이면 포스터 없이 저장 ──
    const malRef = (await posterRef(star.id))!;
    fake.fail = [{ match: 'cdn.myanimelist.net', status: 500 }, { match: 'image.tmdb.org', status: 500 }];
    expect(await call('POST', `/works/${star.id}/info/refresh`)).toMatchObject({ status: 502, code: 'INFO_UNAVAILABLE' });
    expect(await posterRef(star.id)).toBe(malRef);
    const sea = await create({ kind: 'movie', titleKo: '가짜 바다의 여름' });
    // 볼 수 있는 곳도 못 받으면 비워 두고(null), 로고를 못 받으면 이름만
    fake.fail.push({ match: '/watch/providers', status: 500 });
    expect((await call<Info>('PUT', `/works/${sea.id}/info`, { provider: 'tmdb', kind: 'movie', externalId: '2001' })).data).toMatchObject({ title: '가짜 바다의 여름', hasPoster: false, watch: null });
    fake.fail.pop();
    const nameOnly = (await call<Info>('PUT', `/works/${sea.id}/info`, { provider: 'tmdb', kind: 'movie', externalId: '2001' })).data;
    expect(places(nameOnly)).toBe(' / Fake Play,Fake Store / Fake Store');
    // Fake Store 로고는 앞 작품에서 받아 둔 것을 함께 쓴다
    expect(korea(nameOnly).rent.map((s) => s.logo !== null)).toEqual([false, true]);
    // 다시 받기에서 볼 수 있는 곳만 실패하면 앞의 것을 그대로 (받은 때도 그대로)
    fake.fail = [{ match: '/watch/providers', status: 429 }];
    expect(await call('POST', `/works/${sea.id}/info/refresh`)).toMatchObject({ status: 503, code: 'INFO_RATE_LIMITED' });
    expect((await work(sea.id)).info).toEqual(nameOnly);
    fake.fail = [];
    const whole = (await call<Info>('POST', `/works/${sea.id}/info/refresh`)).data;
    expect([whole.hasPoster, korea(whole).rent.every((s) => s.logo !== null)]).toEqual([true, true]);
    // 한국에서 볼 수 있는 곳이 없는 작품: 받았지만 빈 목록
    const nowhere = await create({ titleKo: '볼 곳 없는 가짜' });
    expect(places((await call<Info>('PUT', `/works/${nowhere.id}/info`, { provider: 'tmdb', kind: 'tv', externalId: '1010' })).data)).toBe(' /  / ');
    await call('DELETE', `/works/${nowhere.id}`);

    // ── 나라 고르기: 사용자마다, 앞에 있는 나라가 카드에 먼저. 새로 고른 나라는 뒤에서 바로 받음 ──
    expect((await call('GET', '/info/watch-regions')).data).toEqual({ regions: ['KR', 'JP'] });
    for (const regions of [[], ['kr'], ['KR', 'JP', 'US', 'TW', 'HK', 'GB'], 'KR']) expect((await call('PUT', '/info/watch-regions', { regions })).status, String(regions)).toBe(400);
    const jpOnly = await create({ titleKo: '일본에서만 보는 가짜' });
    const twiceTitle = fake.titles.find((x) => x.tmdb === 1011)!;
    twiceTitle.watchJp = { flatrate: [907] };
    await call('PUT', `/works/${jpOnly.id}/info`, { provider: 'tmdb', kind: 'tv', externalId: '1011' });
    const brief = async () => (await call<Work[]>('GET', '/works')).data.find((x) => x.id === jpOnly.id)!.infoBrief!.streaming;
    expect(await brief()).toMatchObject({ region: 'JP', first: false, services: [{ name: 'ニセNEXT' }] });
    fake.requests.length = 0;
    expect((await call('PUT', '/info/watch-regions', { regions: ['US', 'KR', 'US'] })).data).toEqual({ regions: ['US', 'KR'] });
    await expect.poll(async () => (await work(jpOnly.id)).info!.watch!.pending).toEqual([]);
    expect(places((await work(jpOnly.id)).info, 'US')).toBe('가짜디즈 /  / ');
    expect(places((await work(jpOnly.id)).info, 'JP')).toBeNull();
    expect(await brief()).toMatchObject({ region: 'US', first: true });
    await expect.poll(async () => (await work(sea.id)).info!.watch!.pending).toEqual([]);
    expect(fake.requests.filter((r) => r.startsWith('api.themoviedb.org')).every((r) => r.includes('/watch/providers'))).toBe(true);
    expect((await call('GET', '/info/watch-regions', undefined, OTHER)).data).toEqual({ regions: ['KR', 'JP'] });
    // 받지 못하면 그 나라만 "아직"으로 남고 다른 나라는 그대로
    fake.fail = [{ match: '/watch/providers', status: 500 }];
    await call('PUT', '/info/watch-regions', { regions: ['KR', 'JP'] });
    await expect.poll(() => fake.requests.some((r) => r.includes('/watch/providers'))).toBe(true);
    expect((await work(jpOnly.id)).info!.watch).toMatchObject({ regions: [{ region: 'KR' }], pending: ['JP'] });
    fake.fail = [];
    await at(0).maintain();
    expect((await work(jpOnly.id)).info!.watch!.pending).toEqual([]);
    delete twiceTitle.watchJp;
    await call('DELETE', `/works/${jpOnly.id}`);

    // ── 한꺼번에 찾기: 확실한 것만 제안, 저장하지 않음 ──
    const twice = await create({ titleKo: '두 번 만든 가짜' });
    const wiki = await create({ titleKo: '위키에만 있는 가짜!' }); // 기호·띄어쓰기는 무시
    const drama = await create({ titleKo: '가짜 별' }); // 비슷하지만 똑같지 않음
    const none = await create({ titleKo: '어디에도 없는 제목' });
    const again = await create({ titleKo: '가짜 별의 노래' }); // 같은 제목의 드라마는 세지 않음
    const order = [twice, wiki, drama, none, again, star];
    const s = await call<{ workId: string; result: string; candidate: Candidate | null }[]>('POST', '/info/suggest', { workIds: order.map((x) => x.id), lang: 'ko' });
    expect(s.data.map((x) => [x.result, x.candidate?.provider ?? null, x.candidate?.externalId ?? null])).toEqual([
      ['ambiguous', null, null],
      ['certain', 'wikidata', 'Q9004'],
      ['ambiguous', null, null],
      ['none', null, null],
      ['certain', 'tmdb', '1001'],
      ['linked', null, null],
    ]);
    expect((await call<Work[]>('GET', '/works')).data.filter((x) => x.infoBrief)).toHaveLength(2);

    // ── 다른 사용자·없는 작품·잘못된 번호 ──
    for (const [method, url, body] of [
      ['PUT', `/works/${star.id}/info`, { provider: 'tmdb', kind: 'tv', externalId: '1001' }],
      ['POST', `/works/${star.id}/info/refresh`, {}],
      ['DELETE', `/works/${star.id}/info`, undefined],
    ] as const) {
      expect((await call(method, url, body, OTHER)).status, `${method} ${url}`).toBe(404);
    }
    expect((await call('POST', '/info/suggest', { workIds: [star.id] }, OTHER)).data).toEqual([]);
    expect((await call('PUT', `/works/${twice.id}/info`, { provider: 'tmdb', kind: 'tv', externalId: '99999' })).status).toBe(404);
    expect((await call('PUT', `/works/${twice.id}/info`, { provider: 'tmdb', kind: 'tv', externalId: '../1' })).status).toBe(400);

    // ── 관리자가 멈추면 요청을 보내지 않음 ──
    await integrations.update('tmdb', { paused: true });
    await integrations.update('mal', { paused: true });
    await integrations.update('wikidata', { paused: true });
    expect((await call('GET', '/info/status')).data).toEqual({ tmdb: 'blocked', mal: 'blocked', wikidata: 'blocked' });
    const before = fake.requests.length;
    expect((await search('가짜')).data).toEqual({ candidates: [], problems: [] });
    expect((await call('POST', '/info/suggest', { workIds: [none.id] })).status).toBe(503);
    expect(fake.requests.length).toBe(before);

    // ── 보관 기한: TMDB 는 멈춰서 다시 못 받으면 180일 뒤 지움, 5개월이 지나면 다시 받음 ──
    const seaRef = (await posterRef(sea.id))!;
    const oldLogos = await refsOf('service-logo');
    expect(await at(170).maintain()).toEqual({ refreshed: 0, watched: 0, expired: 0 });
    for (const id of ['tmdb', 'mal', 'wikidata']) await integrations.update(id, { paused: false });
    expect(await at(20).maintain()).toEqual({ refreshed: 0, watched: 0, expired: 0 });
    // 40일: MAL 정보(30일)와, TMDB 는 볼 수 있는 곳만 — 요청은 하나, 정보·포스터·받은 때는 그대로
    const seaInfo = (await work(sea.id)).info!;
    const seaTitle = fake.titles.find((x) => x.tmdb === 2001)!;
    const oldWatch = seaTitle.watch;
    seaTitle.watch = { ...oldWatch, flatrate: [902] };
    fake.requests.length = 0;
    expect(await at(40).maintain()).toEqual({ refreshed: 1, watched: 1, expired: 0 });
    expect(fake.requests.filter((r) => r.startsWith('api.themoviedb.org'))).toEqual([
      expect.stringContaining('/search/tv ニセ星の歌 第1期'), // MAL 작품을 다시 받으며 한국어 제목을 찾음
      expect.stringContaining('/movie/2001/watch/providers'),
    ]);
    const month = (await work(sea.id)).info!;
    expect(places(seaInfo)).toBe(' / Fake Play,Fake Store / Fake Store');
    expect(places(month)).toBe('Fakeving / Fake Play,Fake Store / Fake Store');
    expect(month.watch!.fetchedAt.slice(0, 10)).toBe(new Date(Date.now() + 40 * DAY).toISOString().slice(0, 10));
    expect({ ...month, watch: null }).toEqual({ ...seaInfo, watch: null });
    expect(await posterRef(sea.id)).toBe(seaRef);
    seaTitle.watch = oldWatch;
    // 다음 달까지는 그대로, 못 받으면 앞의 것을 두고 다음에 다시
    expect(await at(60).maintain()).toEqual({ refreshed: 0, watched: 0, expired: 0 });
    fake.fail = [{ match: '/watch/providers', status: 500 }];
    expect((await at(75).maintain()).watched).toBe(0);
    expect((await work(sea.id)).info).toEqual(month);
    fake.fail = [];
    expect((await at(76).maintain()).watched).toBe(1);
    // 160일: 정보와 함께 볼 수 있는 곳도 받으므로 따로 또 받지 않음
    expect(await at(160).maintain()).toEqual({ refreshed: 2, watched: 0, expired: 0 });
    expect(await posterRef(sea.id)).not.toBe(seaRef);
    // 로고도 5개월이 지나면 다시 받고, 이제 쓰지 않는 가짜플릭스·Fakeving 은 지움
    const newLogos = await refsOf('service-logo');
    expect([newLogos.length, newLogos.some((r) => oldLogos.includes(r))]).toEqual([2, false]);
    await expect(storage.read(seaRef)).rejects.toThrow();
    // MAL 에서 없어지면 바로 지움 (연결한 번호는 남음), TMDB 는 기한까지 둠
    fake.titles = fake.titles.filter((t) => t.mal !== 5001 && t.tmdb !== 2001);
    const goneRef = (await posterRef(star.id))!;
    expect(await at(320).maintain()).toEqual({ refreshed: 0, watched: 0, expired: 1 });
    await expect(storage.read(goneRef)).rejects.toThrow();
    w = await work(star.id);
    expect([w.hasPoster, w.titleKo, w.memo]).toEqual([false, '가짜 별의 노래', '내가 적은 메모']);
    expect(w.info).toMatchObject({ provider: 'mal', externalId: '5001', title: null, titleLocal: null, originalTitle: null, genres: [], hasPoster: false, expired: true });
    expect((await work(sea.id)).info!.expired).toBe(false);
    expect(await at(345).maintain()).toEqual({ refreshed: 0, watched: 0, expired: 1 });
    expect((await work(sea.id)).info).toMatchObject({ expired: true, watch: null });
    expect(await refsOf('service-logo')).toEqual([]); // 쓰는 작품이 없어진 로고도 지움

    // ── 볼 수 있는 곳을 받지 않은 작품은 다음 갱신 때 받음 ──
    await call('PUT', `/works/${twice.id}/info`, { provider: 'tmdb', kind: 'tv', externalId: '1001' });
    await db.query('UPDATE media_work_info SET watch = NULL, watch_fetched_at = NULL WHERE work_id = $1', [twice.id]);
    expect((await work(twice.id)).info!.watch).toBeNull();
    expect(await at(1).maintain()).toEqual({ refreshed: 0, watched: 1, expired: 0 });
    expect(places((await work(twice.id)).info)).toBe('가짜플릭스,Fakeving /  / Fake Store');
    // 연동을 멈춰 다시 못 받으면 로고도 6개월 뒤 지움 (이때 작품 정보도 함께)
    await integrations.update('tmdb', { paused: true });
    await at(190).maintain();
    expect((await work(twice.id)).info).toMatchObject({ expired: true, watch: null });
    expect(await refsOf('service-logo')).toEqual([]);
    await integrations.update('tmdb', { paused: false });

    // ── 끊기·작품 지우기: 받은 포스터 파일도 지움 ──
    expect((await call('DELETE', `/works/${star.id}/info`)).status).toBe(200);
    expect(await work(star.id)).toMatchObject({ info: null, infoBrief: null, titleKo: '가짜 별의 노래' });
    expect((await call('DELETE', `/works/${star.id}/info`)).status).toBe(404);
    await call('PUT', `/works/${again.id}/info`, { provider: 'tmdb', kind: 'tv', externalId: '1001' });
    const lastRef = (await posterRef(again.id))!;
    expect((await call('DELETE', `/works/${again.id}`)).status).toBe(200);
    await expect(storage.read(lastRef)).rejects.toThrow();
    expect(await db.query("SELECT ref FROM storage_files WHERE kind = 'poster'")).toEqual([]);
  } finally {
    mod.shutdown(services);
    await new Promise<void>((r) => server.close(() => r()));
  }
  expect(integrations.has('tmdb')).toBe(false);
}

/** 한국 값 하나만 있던 때의 자료 → 나라별 (다시 받지 않아도 한국은 그대로 보임) */
async function oldWatch(db: DbProvider, dir: string): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  const all = path.join(REPO, 'modules', 'media', 'backend', 'migrations');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(all)) if (f < '007') fs.copyFileSync(path.join(all, f), path.join(dir, f));
  await new FileMigrationRunner(db, 'core', path.join(__dirname, '..', 'migrations', 'core')).run();
  await new FileMigrationRunner(db, 'media', dir).run();
  await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [USER, 'u@example.test', 'x']);
  const at = '2026-12-20T00:00:00.000Z';
  const packed = JSON.stringify({ link: null, flatrate: [{ id: 901, name: '가짜플릭스' }], rent: [], buy: [] });
  for (const [work, watch] of [[OTHER, packed], [USER, null]]) {
    await db.query("INSERT INTO media_works (id, user_id, kind, title_ko, search_key, aliases, tags, created_at, updated_at) VALUES ($1, $2, 'series', 't', 't', '[]', '[]', $3, $3)", [work, USER, at]);
    await db.query(
      `INSERT INTO media_work_info (id, user_id, work_id, provider, external_kind, external_id, lang, title, genres, watch_kr, watch_fetched_at, fetched_at, created_at)
       VALUES ($1, $2, $1, 'tmdb', 'tv', '1', 'ko', 't', '[]', $3, $4, $4, $4)`,
      [work, USER, watch, at],
    );
  }
  await new FileMigrationRunner(db, 'media', all).run();
  const { infoRow, toInfo } = (await import(path.join(REPO, 'modules', 'media', 'backend', 'info', 'rows.ts'))) as {
    infoRow(db: DbProvider, user: string, work: string): Promise<Record<string, unknown>>;
    toInfo(db: DbProvider, row: Record<string, unknown>): Promise<Info>;
  };
  expect((await toInfo(db, await infoRow(db, USER, OTHER))).watch).toMatchObject({ regions: [{ region: 'KR', flatrate: [{ id: 901, name: '가짜플릭스' }] }], pending: ['JP'] });
  expect((await toInfo(db, await infoRow(db, USER, USER))).watch).toBeNull();
}

describe('미디어 기록 — 작품 정보 찾기·연결 (가짜 공급자)', () => {
  it('예전 한국 값은 그대로 이어서 보임 (마이그레이션 007)', async () => {
    const { SqliteProvider } = await import('@fieldstack/core');
    const lite = new SqliteProvider({ connectionString: path.join(tmpRoot, 'old.db') });
    await lite.connect();
    const pg = await createTestPg();
    const db = pgliteProvider(pg);
    await db.connect();
    try {
      await oldWatch(lite, path.join(tmpRoot, 'old-lite'));
      await oldWatch(db, path.join(tmpRoot, 'old-pg'));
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
    const name = `fs_media_info_${Date.now().toString(36)}`;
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
