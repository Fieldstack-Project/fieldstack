import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import { createTestPg, pgliteProvider } from '../../../apps/api/src/test-support/pglite-db';
import { progressText, recordText, runText, skippedText } from '../frontend/api';
import ko from '../frontend/locales/ko.json';
import { reachedEnd, seriesProgress, type SeriesItem } from '../types/series.js';
import type { MediaEntry, WatchRun } from '../types/index.js';
import { MediaError } from './errors.js';
import { MediaService } from './service.js';
import { createRunSchema, setStatusSchema, updateRunSchema } from './validation.js';

// ── 시작 화수: 앞부분을 건너뛰고 N화부터 보기 ─────────────────────────────

vi.mock('../frontend/i18n', () => ({
  t: (key: string, values: Record<string, unknown> = {}) => {
    const text = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], ko) as string;
    return text.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(values[k]));
  },
}));

const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const DIR = path.join(__dirname, 'migrations');
const code = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof MediaError ? e.code : String(e)));
const last = (e: MediaEntry) => e.runs[e.runs.length - 1]!;
const brief = (e: MediaEntry) => [e.status, last(e).startEpisode, last(e).lastEpisode];
/** 화면에 보이는 글 — 뒤는 흐리게 보이는 부분 */
const shown = (e: MediaEntry) => [progressText(e), skippedText(last(e))];

async function scenario(db: DbProvider): Promise<unknown[]> {
  const out: unknown[] = [];
  const svc = new MediaService(db, null, { todayOf: async () => '2026-12-30' });
  const work = await svc.createWork(USER, {
    kind: 'series',
    titleKo: '가짜 탐정',
    entries: [
      { entryType: 'season', seqNumber: 1, label: '1기', totalEpisodes: 27 },
      { entryType: 'season', seqNumber: 2, label: '2기' },
      { entryType: 'movie', label: '극장판' },
    ],
  });
  const [a, b, film] = work.entries.map((e) => e.id) as [string, string, string];

  // 25화부터 시작 → 첫 +1화가 25화, 되돌리면 24화가 아니라 "아직 안 봄"
  const started = await svc.setStatus(USER, a, 'watching', undefined, 25);
  expect(brief(started.entry)).toEqual(['watching', 25, 0]);
  expect(shown(started.entry)).toEqual(['25화부터 · 전 27화', '1~24화 건너뜀']);
  const first = await svc.nextEpisode(USER, a);
  expect([brief(first.entry), first.message]).toEqual([['watching', 25, 25], '25화를 봤습니다.']);
  expect(shown(first.entry)).toEqual(['25 / 27화', '1~24화 건너뜀']);
  expect(brief((await svc.undo(USER, a)).entry)).toEqual(['watching', 25, 0]);
  await svc.nextEpisode(USER, a);
  const second = await svc.nextEpisode(USER, a);
  expect([shown(second.entry), second.message]).toEqual([['25~26 / 27화', '1~24화 건너뜀'], '25~26화를 봤습니다.']);
  expect(brief((await svc.undo(USER, a)).entry)).toEqual(['watching', 25, 25]);
  await svc.nextEpisode(USER, a);

  // 본 기록보다 뒤로는 못 바꾸고 기록은 그대로. 앞이나 같은 화로는 바꿀 수 있음
  const run = last((await svc.getEntry(USER, a))!).id;
  expect(await code(svc.updateRun(USER, run, { startEpisode: 27 }))).toBe('START_AFTER_RECORDED');
  expect(await code(svc.updateRun(USER, run, { lastEpisode: 20 }))).toBe('START_AFTER_RECORDED');
  expect(brief((await svc.getEntry(USER, a))!)).toEqual(['watching', 25, 26]);
  // 26화부터로 바꾼 뒤 되돌리면 25화가 아니라 "아직 안 봄"
  expect(brief((await svc.updateRun(USER, run, { startEpisode: 26 }))!)).toEqual(['watching', 26, 26]);
  expect(brief((await svc.undo(USER, a)).entry)).toEqual(['watching', 26, 0]);
  expect(await code(svc.updateRun(USER, run, { startEpisode: 28 }))).toBe('START_AFTER_TOTAL');
  await svc.updateRun(USER, run, { startEpisode: 25 });

  // 마지막 화까지 → 완료, 건너뛴 기록은 남음. 완료를 되돌려도 시작 화수는 그대로
  for (let i = 0; i < 2; i++) await svc.nextEpisode(USER, a);
  const done = await svc.nextEpisode(USER, a);
  expect(brief(done.entry)).toEqual(['completed', 25, 27]);
  expect(shown(done.entry)).toEqual(['25~27 / 27화', '1~24화 건너뜀']);
  expect(brief((await svc.undo(USER, a)).entry)).toEqual(['watching', 25, 26]);
  await svc.setStatus(USER, a, 'completed');

  // 다시 보기 → 시작 화수는 새로 정함 (지난 회차 것은 그대로)
  const again = await svc.startRewatch(USER, a);
  expect(again.entry.runs.map((r) => r.startEpisode)).toEqual([25, null]);
  const picked = (await svc.updateRun(USER, last(again.entry).id, { startEpisode: 10 }))!;
  expect(picked.runs.map((r) => [r.startEpisode, r.lastEpisode])).toEqual([[25, 27], [10, 0]]);
  expect(brief((await svc.nextEpisode(USER, a)).entry)).toEqual(['watching', 10, 10]);

  // 시작 화수를 정하지 않으면 지금처럼 1화부터
  expect(brief((await svc.nextEpisode(USER, b)).entry)).toEqual(['watching', null, 1]);
  await svc.undo(USER, b);
  expect(brief((await svc.addRun(USER, b, { status: 'watching', startEpisode: 3 }))!)).toEqual(['watching', 3, null]);
  expect(brief((await svc.nextEpisode(USER, b)).entry)).toEqual(['watching', 3, 3]);
  expect(brief((await svc.updateRun(USER, last((await svc.getEntry(USER, b))!).id, { startEpisode: null }))!)).toEqual(['watching', null, 3]);

  // 보는 중에 지난 시청 기록을 넣어도 지금 보는 회차가 그대로 맨 뒤 — 이어서 기록하고 되돌릴 수 있음
  const past = (await svc.addRun(USER, b, { status: 'completed', finishedOn: '2020-01-01' }))!;
  expect([brief(past), past.completedCount]).toEqual([['watching', null, 3], 1]);
  expect(past.runs.map((r) => [r.runNumber, r.status])).toEqual([[1, 'completed'], [2, 'watching']]);
  expect(brief((await svc.nextEpisode(USER, b)).entry)).toEqual(['watching', null, 4]);
  expect(brief((await svc.undo(USER, b)).entry)).toEqual(['watching', null, 3]);

  // 안 되는 것: 이미 보는 중, 시청 중이 아닌 상태, 극장판
  expect(await code(svc.setStatus(USER, b, 'watching', undefined, 5))).toBe('ALREADY_WATCHING');
  expect(await code(svc.setStatus(USER, b, 'on_hold', undefined, 5))).toBe('NO_START_EPISODE');
  expect(await code(svc.setStatus(USER, film, 'watching', undefined, 5))).toBe('NO_START_EPISODE');
  expect((await svc.getEntry(USER, film))!.runs).toEqual([]);

  for (const id of [a, b, film]) {
    const e = (await svc.getEntry(USER, id))!;
    out.push([e.status, e.lastAction?.summary ?? null, e.runs.map((r) => [r.runNumber, r.status, r.startEpisode, r.lastEpisode, r.startedOn, r.finishedOn])]);
  }
  return out;
}

describe('시작 화수', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-start-'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('+1·되돌리기·고치기·다시 보기 — SQLite 와 PostgreSQL(PGlite) 결과가 같다', async () => {
    const sqlite = new SqliteProvider({ connectionString: path.join(tmp, 'a.db') });
    await sqlite.connect();
    await new FileMigrationRunner(sqlite, 'media', DIR).run();
    const a = await scenario(sqlite);
    await sqlite.disconnect();
    const pg = await createTestPg();
    const pdb = pgliteProvider(pg);
    await pdb.connect();
    await new FileMigrationRunner(pdb, 'media', DIR).run();
    const b = await scenario(pdb);
    await pg.close();
    expect(a).toEqual(b);
  }, 60_000);

  it('예전 기록은 빈 값으로 그대로이고, 나중에 정할 수 있다', async () => {
    const old = path.join(tmp, 'old');
    fs.mkdirSync(old);
    for (const f of fs.readdirSync(DIR)) if (f < '011') fs.copyFileSync(path.join(DIR, f), path.join(old, f));
    const db = new SqliteProvider({ connectionString: path.join(tmp, 'b.db') });
    await db.connect();
    await new FileMigrationRunner(db, 'media', old).run();
    const id = (n: number) => `0b6f1b9e-0000-4222-8333-00000000000${n}`;
    await db.query("INSERT INTO media_works (id, user_id, kind, title_ko) VALUES ($1, $2, 'series', '가짜')", [id(1), USER]);
    await db.query("INSERT INTO media_entries (id, user_id, work_id, entry_type, status) VALUES ($1, $2, $3, 'season', 'watching')", [id(2), USER, id(1)]);
    await db.query("INSERT INTO media_watch_runs (id, user_id, entry_id, run_number, status, last_episode) VALUES ($1, $2, $3, 1, 'watching', 30)", [id(3), USER, id(2)]);
    await new FileMigrationRunner(db, 'media', DIR).run();
    const svc = new MediaService(db, null, { todayOf: async () => '2026-12-30' });
    const before = (await svc.getEntry(USER, id(2)))!;
    expect([brief(before), shown(before)]).toEqual([['watching', null, 30], ['30화', null]]);
    const after = (await svc.updateRun(USER, id(3), { startEpisode: 25 }))!;
    expect([brief(after), shown(after)]).toEqual([['watching', 25, 30], ['25~30화', '1~24화 건너뜀']]);
    await db.disconnect();
  });

  it('1화부터는 비운 것과 같다', () => {
    expect([0, 1, 2, null].map((startEpisode) => updateRunSchema.parse({ startEpisode }).startEpisode)).toEqual([null, null, 2, null]);
    expect(createRunSchema.parse({ status: 'watching' })).toEqual({ status: 'watching' });
    expect(setStatusSchema.parse({ status: 'watching', startEpisode: 25 })).toEqual({ status: 'watching', startEpisode: 25 });
    for (const bad of [-1, 2.5, '25', 100001]) expect(updateRunSchema.safeParse({ startEpisode: bad }).success, String(bad)).toBe(false);
  });
});

describe('시작 화수 — 화면 문구와 진행', () => {
  const run = (status: WatchRun['status'], startEpisode: number | null, lastEpisode: number | null) => ({ status, startEpisode, lastEpisode }) as WatchRun;
  const entry = (over: Partial<MediaEntry>): MediaEntry =>
    ({ id: 'a', entryType: 'season', totalEpisodes: null, status: 'watching', completedCount: 0, series: { episodes: 50, byUser: false }, runs: [], ...over }) as MediaEntry;
  const card = { id: 'c', type: 'season', relation: null, year: 2026, episodes: 50, entryIds: ['a'] } as unknown as SeriesItem;
  const progress = (e: MediaEntry, item = card) => seriesProgress([item], [e], 2026)!.episodes;

  it('문구', () => {
    expect(runText(run('watching', 25, 30))).toBe('25~30화');
    expect(runText(run('watching', 25, 0))).toBe('25화부터');
    expect(runText(run('watching', null, null))).toBe('화수 미상');
    expect(skippedText(run('watching', 2, 5))).toBe('1화 건너뜀');
    expect(recordText(entry({ runs: [run('watching', 25, 30)] }))).toBe('보는 중 25~30화');
    expect(recordText(entry({ runs: [run('watching', null, 30)] }))).toBe('보는 중 30/50');
  });
  it('전체 진행은 본 화수만 세고 건너뛴 화수는 따로', () => {
    expect(progress(entry({ runs: [run('watching', 25, 30)] }))).toEqual({ total: 50, watched: 6, skipped: 24 });
    expect(progress(entry({ runs: [run('watching', 25, 0)] }))).toEqual({ total: 50, watched: 0, skipped: 24 });
    expect(progress(entry({ status: 'completed', completedCount: 1, runs: [run('completed', 25, 50)] }))).toEqual({ total: 50, watched: 26, skipped: 24 });
    // 다시 볼 때 처음부터 다 봤으면 건너뛴 것이 없음, 다시 보는 중이면 지난 완료 기준
    expect(progress(entry({ status: 'completed', completedCount: 2, runs: [run('completed', 25, 50), run('completed', null, 50)] }))).toEqual({ total: 50, watched: 50, skipped: 0 });
    expect(progress(entry({ completedCount: 1, runs: [run('completed', 25, 50), run('watching', null, 3)] }))).toEqual({ total: 50, watched: 26, skipped: 24 });
    // 회차를 모르는 시즌
    expect(progress(entry({ series: null, runs: [run('watching', 25, 30)] }), { ...card, episodes: null })).toEqual({ total: null, watched: 6, skipped: 24 });
  });
  it('마지막 화까지 보면 건너뛴 것과 상관없이 완료로 바꿀지 묻는다', () => {
    expect(reachedEnd(entry({ runs: [run('watching', 25, 50)] }))).toBe(true);
    expect(reachedEnd(entry({ runs: [run('watching', 25, 49)] }))).toBe(false);
  });
});
