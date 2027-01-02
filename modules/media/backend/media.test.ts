import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import { BookService } from './books.js';
import { buildSearchKey, normalizeSearch } from './search.js';
import { MediaError, MediaService } from './service.js';
import { createTestPg, pgliteProvider } from '../../../apps/api/src/test-support/pglite-db';

// ── 미디어 기록 (단계 15) — 서비스 시나리오를 SQLite·PostgreSQL(PGlite)에서 같은 결과로 ─────────
// 재시청(지난 완료 기록 보존)·후속작 대기·보유 상태·다음 화와 되돌리기·검색·사용자 분리.

const ROOT = path.resolve(__dirname, '..', '..', '..');
const MIGRATIONS = {
  core: path.join(ROOT, 'apps', 'api', 'src', 'migrations', 'core'),
  media: path.join(ROOT, 'modules', 'media', 'backend', 'migrations'),
};
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';

async function migrate(db: DbProvider): Promise<void> {
  for (const [mod, dir] of Object.entries(MIGRATIONS)) await new FileMigrationRunner(db, mod, dir).run();
}

/** id·시각처럼 DB 마다 다른 값은 비교에서 뺀다 */
function strip<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) =>
      /^(id|.*Id|createdAt|updatedAt|userEditedAt)$/.test(key) && v !== null ? '<x>' : key === 'categoryIds' ? (v as unknown[]).length : v,
    ),
  ) as T;
}

async function expectError(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof MediaError && e.code === code);
}

async function scenario(db: DbProvider) {
  let day = '2026-01-01';
  const svc = new MediaService(db, null, { todayOf: async () => day });

  // 분류: 처음 한 번 기본 3개
  const cats = await svc.listCategories(USER);
  expect(cats.map((c) => c.name)).toEqual(['TOP Pick', 'Middle Pick', 'HOT']);
  const top = cats[0]!;

  // ── 작품 + 시즌·파트·OVA ──
  const work = await svc.createWork(USER, {
    kind: 'series',
    titleKo: '진격의 거인',
    titleJa: '進撃の巨人',
    titleEn: 'Attack on Titan',
    aliases: ['진격거', 'AoT', 'シンゲキ'],
    tags: ['다크 판타지'],
    categoryIds: [top.id],
    entries: [
      { entryType: 'season', seqNumber: 1, label: '1기', totalEpisodes: 3 },
      { entryType: 'season', seqNumber: 2, label: '2기', totalEpisodes: 12, status: 'completed' },
      { entryType: 'part', seqNumber: 1, label: 'Final Season Part 1', title: '최종장', totalEpisodes: null },
      { entryType: 'ova', label: 'OVA', title: '후회 없는 선택' },
    ],
  });
  const [s1, s2, p1, ova] = work.entries;
  expect(work.entries.map((e) => [e.entryType, e.label, e.status, e.runs.length])).toEqual([
    ['season', '1기', 'planned', 0],
    ['season', '2기', 'completed', 1], // 처음부터 완료 → 날짜 모름(미상) 1회차
    ['part', 'Final Season Part 1', 'planned', 0],
    ['ova', 'OVA', 'planned', 0],
  ]);
  expect(work.entries[1]!.runs[0]).toMatchObject({ status: 'completed', startedOn: null, finishedOn: null, lastEpisode: null });
  const movie = await svc.createWork(USER, { kind: 'movie', titleKo: '너의 이름은.', titleJa: '君の名は。', titleEn: 'Your Name.' });
  expect(movie.entries.map((e) => e.entryType)).toEqual(['movie']);

  // ── 검색: 어느 제목·별칭·항목 제목으로도, 띄어쓰기·대소문자·기호 무시 ──
  const found = async (q: string) => (await svc.listWorks(USER, { q })).map((w) => w.titleKo);
  const searches = {
    ko: await found('진격의거인'),
    koSpaced: await found('진 격 의  거 인'),
    ja: await found('進撃'),
    en: await found('attack ON titan'),
    alias: await found('aot'),
    aliasKo: await found('진격 거'),
    katakanaToHiragana: await found('しんげき'),
    entryTitle: await found('후회없는선택'),
    movie: await found('너의이름은'),
    movieJa: await found('君の名は'),
    none: await found('없는 제목'),
    symbolsOnly: await found('%_|'),
  };
  expect(searches.ko).toEqual(['진격의 거인']);
  expect(searches.koSpaced).toEqual(['진격의 거인']);
  expect(searches.ja).toEqual(['진격의 거인']);
  expect(searches.en).toEqual(['진격의 거인']);
  expect(searches.alias).toEqual(['진격의 거인']);
  expect(searches.aliasKo).toEqual(['진격의 거인']);
  expect(searches.katakanaToHiragana).toEqual(['진격의 거인']);
  expect(searches.entryTitle).toEqual(['진격의 거인']);
  expect(searches.movie).toEqual(['너의 이름은.']);
  expect(searches.movieJa).toEqual(['너의 이름은.']);
  expect(searches.none).toEqual([]);
  expect(searches.symbolsOnly).toEqual([]);

  // ── 다음 화 + 되돌리기 ──
  const n1 = await svc.nextEpisode(USER, s1!.id);
  expect(n1.entry).toMatchObject({ status: 'watching' });
  expect(n1.entry.runs).toHaveLength(1);
  expect(n1.entry.runs[0]).toMatchObject({ runNumber: 1, status: 'watching', lastEpisode: 1, startedOn: '2026-01-01' });
  day = '2026-01-02';
  const n2 = await svc.nextEpisode(USER, s1!.id);
  expect(n2.entry.runs[0]!.lastEpisode).toBe(2);
  expect(n2.entry.lastAction?.summary).toBe('2화 기록');
  // 잘못 누름 → 되돌리기 → 1화
  const u1 = await svc.undo(USER, s1!.id);
  expect(u1.entry.runs[0]!.lastEpisode).toBe(1);
  expect(u1.message).toContain('2화 기록');
  // 한 번 더 되돌리면 시청 전으로 (1회차도 사라짐)
  const u2 = await svc.undo(USER, s1!.id);
  expect(u2.entry).toMatchObject({ status: 'planned', runs: [], lastAction: null });
  await expectError(svc.undo(USER, s1!.id), 'NOTHING_TO_UNDO');
  // 다시 1·2·3화 (3화 = 마지막 화 → 완료)
  day = '2026-01-05';
  await svc.nextEpisode(USER, s1!.id);
  await svc.nextEpisode(USER, s1!.id);
  const last = await svc.nextEpisode(USER, s1!.id);
  expect(last.entry).toMatchObject({ status: 'completed', completedCount: 1 });
  expect(last.entry.runs[0]).toMatchObject({ status: 'completed', lastEpisode: 3, startedOn: '2026-01-05', finishedOn: '2026-01-05' });
  await expectError(svc.nextEpisode(USER, s1!.id), 'NEED_REWATCH');

  // ── 재시청: 지난 완료 기록이 그대로 남는다 ──
  day = '2026-03-01';
  const rw = await svc.startRewatch(USER, s1!.id);
  expect(rw.entry.runs.map((r) => [r.runNumber, r.status, r.lastEpisode, r.finishedOn])).toEqual([
    [1, 'completed', 3, '2026-01-05'],
    [2, 'watching', 0, null],
  ]);
  await expectError(svc.startRewatch(USER, s1!.id), 'ALREADY_WATCHING');
  // 재시청을 잘못 눌렀다면 되돌리기 — 2회차만 사라지고 1회차 완료는 그대로
  const rwUndo = await svc.undo(USER, s1!.id);
  expect(rwUndo.entry.status).toBe('completed');
  expect(rwUndo.entry.runs.map((r) => [r.runNumber, r.status, r.finishedOn])).toEqual([[1, 'completed', '2026-01-05']]);
  await svc.startRewatch(USER, s1!.id);
  await svc.nextEpisode(USER, s1!.id);
  // 재시청 중 보류 → 다시 시청 중 → 완료
  const hold = await svc.setStatus(USER, s1!.id, 'on_hold');
  expect(hold.entry.runs[1]).toMatchObject({ status: 'on_hold', lastEpisode: 1 });
  day = '2026-03-09';
  await svc.setStatus(USER, s1!.id, 'watching');
  const done2 = await svc.setStatus(USER, s1!.id, 'completed');
  expect(done2.entry.completedCount).toBe(2);
  expect(done2.entry.runs.map((r) => [r.runNumber, r.status, r.lastEpisode, r.startedOn, r.finishedOn])).toEqual([
    [1, 'completed', 3, '2026-01-05', '2026-01-05'],
    [2, 'completed', 3, '2026-03-01', '2026-03-09'],
  ]);

  // ── 후속작 대기: 2기는 완주(회차 완료 그대로) + 후속작 대기 ──
  const wait = await svc.setStatus(USER, s2!.id, 'waiting_sequel');
  expect(wait.entry.status).toBe('waiting_sequel');
  expect(wait.entry.runs).toHaveLength(1);
  expect(wait.entry.runs[0]!.status).toBe('completed');
  // 완료 날짜를 모르는 채로 "완료" (date: null = 미상)
  const unknownDate = await svc.setStatus(USER, ova!.id, 'completed', null);
  expect(unknownDate.entry.runs[0]).toMatchObject({ status: 'completed', finishedOn: null, startedOn: null });

  // ── 되돌리기는 그 뒤에 직접 고쳤으면 막힘 (고친 것을 덮어쓰지 않음) ──
  await svc.nextEpisode(USER, p1!.id);
  const p1Run = (await svc.getEntry(USER, p1!.id))!.runs[0]!;
  await svc.updateRun(USER, p1Run.id, { lastEpisode: 5 });
  expect((await svc.getEntry(USER, p1!.id))!.lastAction).toBeNull();
  await expectError(svc.undo(USER, p1!.id), 'UNDO_STALE');
  // 지난 시청 기록을 손으로 넣기 (예전에 한 번 봤음 — 날짜 모름)
  const added = await svc.addRun(USER, movie.entries[0]!.id, { status: 'completed' });
  expect(added!.runs[0]).toMatchObject({ runNumber: 1, status: 'completed', startedOn: null, finishedOn: null });
  expect(added!.status).toBe('completed'); // 예정이던 영화 → 본 기록을 넣으면 완료
  // 끝낸 날이 시작한 날보다 앞이면 거절. 예전에 그렇게 적힌 기록도 날짜를 안 바꾸면 메모는 고칠 수 있다
  const filmId = movie.entries[0]!.id;
  await expectError(svc.addRun(USER, filmId, { status: 'completed', startedOn: '2026-03-02', finishedOn: '2026-03-01' }), 'FINISHED_BEFORE_STARTED');
  const filmRun = (await svc.getEntry(USER, filmId))!.runs[0]!.id;
  const dates = async (input: Parameters<typeof svc.updateRun>[2]) => {
    const r = (await svc.updateRun(USER, filmRun, input))!.runs[0]!;
    return [r.startedOn, r.finishedOn, r.memo];
  };
  expect(await dates({ startedOn: '2026-03-02', finishedOn: '2026-03-02' })).toEqual(['2026-03-02', '2026-03-02', null]);
  await expectError(dates({ finishedOn: '2026-03-01' }), 'FINISHED_BEFORE_STARTED');
  await db.query('UPDATE media_watch_runs SET finished_on = $1 WHERE id = $2', ['2026-03-01', filmRun]);
  expect(await dates({ startedOn: '2026-03-02', finishedOn: '2026-03-01', memo: '메모' })).toEqual(['2026-03-02', '2026-03-01', '메모']);
  expect(await dates({ startedOn: null, finishedOn: null, memo: null })).toEqual([null, null, null]);

  // ── 후기 · 소장 · 링크 ──
  const review = await svc.addReview(USER, work.id, { body: '자유 서술 후기 (가짜 시험 문장)', memo: '메모' });
  expect(review!.userEditedAt).not.toBeNull();
  const seasonReview = await svc.addReview(USER, work.id, { entryId: s2!.id, body: '2기 후기' });
  await svc.updateReview(USER, review!.id, { body: '고친 후기' });
  const paper = await svc.addOwned(USER, work.id, { itemType: 'paper_book', label: '원작 만화', quantity: 34, owned: true, store: '서점' });
  await svc.addOwned(USER, work.id, { itemType: 'ebook', label: '전자책', quantity: null }); // 수량 미상
  await svc.addOwned(USER, work.id, { itemType: 'goods', label: '아크릴 스탠드', quantity: 2, owned: false });
  await svc.addOwned(USER, work.id, { itemType: 'episodes', entryId: s1!.id, label: '1기 전편 구매', quantity: 3 });
  await svc.updateOwned(USER, paper!.id, { quantity: 35 });
  await svc.addLink(USER, work.id, { linkType: 'ott', label: '가짜 OTT', version: '무삭제판', url: 'https://ott.example.test/aot' });
  await svc.addLink(USER, work.id, { linkType: 'wiki', label: '위키', url: 'https://wiki.example.test/aot' });
  await expectError(svc.addReview(USER, work.id, { entryId: movie.entries[0]!.id, body: 'x' }), 'UNKNOWN_ENTRY');

  // ── 분류 이름 바꾸기 → 작품에 그대로 반영 (같은 분류) ──
  await svc.updateCategory(USER, top.id, { name: 'TOP Pick ★' });
  await expectError(svc.createCategory(USER, { name: 'HOT' }), 'CATEGORY_EXISTS');

  // ── 항목을 지워도 그 항목 후기는 작품 후기로 남음 ──
  await svc.deleteEntry(USER, s2!.id);
  const afterDelete = await svc.getWork(USER, work.id);
  expect(afterDelete!.reviews.find((r) => r.id === seasonReview!.id)?.entryId).toBeNull();

  // ── 다른 사용자: 보이지도 바뀌지도 않음 ──
  expect(await svc.getWork(OTHER, work.id)).toBeNull();
  expect(await svc.listWorks(OTHER)).toEqual([]);
  await expectError(svc.nextEpisode(OTHER, s1!.id), 'NOT_FOUND');
  await expectError(svc.undo(OTHER, s1!.id), 'NOT_FOUND');
  expect(await svc.updateRun(OTHER, p1Run.id, { lastEpisode: 99 })).toBeNull();
  expect(await svc.updateReview(OTHER, review!.id, { body: '남의 후기' })).toBeNull();
  expect(await svc.deleteChild(OTHER, 'media_owned', paper!.id)).toBe(false);
  expect(await svc.deleteWork(OTHER, work.id)).toBe(false);
  expect(await svc.updateCategory(OTHER, top.id, { name: 'x' })).toBeNull();
  expect(await svc.updateWork(OTHER, work.id, { categoryIds: [] })).toBeNull();
  expect((await svc.listCategories(OTHER)).map((c) => c.name)).toEqual(['TOP Pick', 'Middle Pick', 'HOT']);
  await expectError(svc.updateWork(USER, work.id, { categoryIds: [(await svc.listCategories(OTHER))[0]!.id] }), 'UNKNOWN_CATEGORY');

  // ── 상태 필터 ──
  const byStatus = {
    completed: (await svc.listWorks(USER, { status: 'completed' })).map((w) => w.titleKo),
    watching: (await svc.listWorks(USER, { status: 'watching' })).map((w) => w.titleKo),
    movies: (await svc.listWorks(USER, { kind: 'movie' })).map((w) => w.titleKo),
    category: (await svc.listWorks(USER, { category: top.id })).map((w) => w.titleKo),
    tag: (await svc.listWorks(USER, { tag: '다크판타지' })).map((w) => w.titleKo),
  };
  const final = await svc.getWork(USER, work.id);
  const finalMovie = await svc.getWork(USER, movie.id);
  return { final, finalMovie, byStatus, categories: await svc.listCategories(USER) };
}

/** 원작 도서와 보유 권수 */
async function bookScenario(db: DbProvider) {
  const svc = new MediaService(db, null);
  const books = new BookService(db);
  const work = await svc.createWork(USER, { kind: 'series', titleKo: '가짜 도서관' });
  const other = await svc.createWork(OTHER, { kind: 'series', titleKo: '남의 작품' });

  const manga = await books.create(USER, { workId: work.id, title: '가짜 도서관', bookType: 'manga', totalVolumes: 12, ownedPaper: 3, ownedEbook: 1 });
  expect(manga).toMatchObject({ ownership: 'owned', ownedVolumes: 3, ownedPaper: 3, ownedEbook: 1, isOriginal: true });
  await books.create(USER, { workId: work.id, title: '가짜 도서관 앤솔로지', isOriginal: false, ownership: 'planned' });
  const novel = await books.create(USER, { workId: work.id, title: '가짜 도서관', bookType: 'light_novel', ownership: 'owned' });
  expect(novel.ownedVolumes).toBeNull(); // 보유하지만 권수 미상
  const alone = await books.create(USER, { title: '애니 없는 책', bookType: 'novel', totalVolumes: 1 });
  expect(alone).toMatchObject({ workId: null, ownership: 'none', ownedVolumes: 0 });

  // 권수와 보유 상태가 서로 맞게
  await expectError(books.create(USER, { title: 'x', totalVolumes: 2, ownedVolumes: 3 }), 'INVALID_INPUT');
  await expectError(books.create(USER, { title: 'x', ownership: 'none', ownedVolumes: 1 }), 'INVALID_INPUT');
  await expectError(books.update(USER, manga.id, { ownedVolumes: 2 }), 'INVALID_INPUT'); // 종이책이 3권인데
  expect(await books.update(USER, manga.id, { ownedVolumes: 4, ownedPaper: 4 })).toMatchObject({ ownership: 'owned', ownedVolumes: 4, ownedEbook: 1 });
  expect(await books.update(USER, alone.id, { ownedVolumes: 1 })).toMatchObject({ ownership: 'owned', ownedVolumes: 1 });
  expect(await books.update(USER, alone.id, { ownership: 'planned' })).toMatchObject({ ownership: 'planned', ownedVolumes: 0, title: '애니 없는 책' });

  // 목록·상세에 함께 (원작이 먼저), 검색
  const listed = (await svc.listWorks(USER, { q: '가짜 도서관' }))[0]!;
  expect(listed.books.map((b) => [b.bookType, b.isOriginal])).toEqual([['manga', true], ['light_novel', true], [null, false]]);
  expect((await svc.getWork(USER, work.id))!.books).toEqual(listed.books);
  expect((await books.list(USER, '애니없는')).map((b) => b.title)).toEqual(['애니 없는 책']);
  expect(await books.list(USER, '%_|')).toEqual([]);

  // 다른 사용자
  expect(await books.list(OTHER)).toEqual([]);
  expect(await books.update(OTHER, manga.id, { title: 'x' })).toBeNull();
  expect(await books.remove(OTHER, manga.id)).toBe(false);
  await expectError(books.create(USER, { title: 'x', workId: other.id }), 'UNKNOWN_WORK');
  await expectError(books.update(USER, manga.id, { workId: other.id }), 'UNKNOWN_WORK');

  // 붙이고 떼기, 작품을 지워도 도서는 남는다
  expect((await books.update(USER, alone.id, { workId: work.id }))!.workId).toBe(work.id);
  await svc.deleteWork(USER, work.id);
  const left = await books.list(USER);
  expect(left.map((b) => b.workId)).toEqual([null, null, null, null]);
  expect(await books.remove(USER, alone.id)).toBe(true);
  return left;
}

describe('검색 정규화', () => {
  it('띄어쓰기·대소문자·기호·전각·가타카나를 무시한다', () => {
    expect(normalizeSearch('진격의 거인')).toBe('진격의거인');
    expect(normalizeSearch('Re:ゼロから始める')).toBe('reぜろから始める');
    expect(normalizeSearch('ＡＢＣ　１２３')).toBe('abc123');
    expect(normalizeSearch('ｼﾝｹﾞｷ')).toBe('しんげき');
    expect(normalizeSearch('%_|')).toBe('');
    expect(buildSearchKey(['A b', 'ab', null, ''])).toBe('|ab|');
  });
});

describe('미디어 기록 — SQLite 와 PostgreSQL(PGlite) 결과가 같다', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-media-'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('같은 시나리오', async () => {
    const sqlite = new SqliteProvider({ connectionString: path.join(tmp, 'media.db') });
    await sqlite.connect();
    await migrate(sqlite);
    const a = await scenario(sqlite);
    const booksA = await bookScenario(sqlite);
    await sqlite.disconnect();

    const pg = await createTestPg();
    const pdb = pgliteProvider(pg);
    await pdb.connect();
    await migrate(pdb);
    const b = await scenario(pdb);
    const booksB = await bookScenario(pdb);
    await pg.close();

    expect(strip(a)).toEqual(strip(b));
    expect(strip(booksA)).toEqual(strip(booksB));
    // 보존: 재시청(완료 2번)·후속작 대기 자리·보유/미보유·수량 미상
    const s1 = a.final!.entries.find((e) => e.label === '1기')!;
    expect(s1.completedCount).toBe(2);
    expect(a.final!.owned.map((o) => [o.itemType, o.quantity, o.owned])).toEqual([
      ['paper_book', 35, true],
      ['ebook', null, true],
      ['goods', 2, false],
      ['episodes', 3, true],
    ]);
    expect(a.final!.ownedCount).toBe(3);
    expect(a.final!.links.map((l) => [l.linkType, l.version])).toEqual([
      ['ott', '무삭제판'],
      ['wiki', null],
    ]);
    expect(a.byStatus).toEqual({
      completed: ['진격의 거인', '너의 이름은.'], // 최근에 바뀐 작품이 위
      watching: ['진격의 거인'],
      movies: ['너의 이름은.'],
      category: ['진격의 거인'],
      tag: ['진격의 거인'],
    });
    expect(a.categories.map((c) => c.name)).toEqual(['TOP Pick ★', 'Middle Pick', 'HOT']);
  }, 60_000);
});
