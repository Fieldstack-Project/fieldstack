import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import type { ImportApplyResult, ImportPreview, ImportPreviewItem } from '../../types/import.js';
import { MediaError, MediaService } from '../service.js';
import { interpretOwned, interpretWatch, parseDate, parseEntryNames } from './interpret.js';
import { readNotionExport } from './notion-files.js';
import { listIntent, parseTitles, readRecords, titleKeys } from './records.js';
import { ImportService } from './service.js';
import { readZip } from './zip.js';
import { PAGE_ID, ROW_IDS, fakeNotionExport, makeZip } from '../../../../apps/api/src/test-support/fake-notion';
import { createTestPg, pgliteProvider } from '../../../../apps/api/src/test-support/pglite-db';

// ── 노션 가져오기 (단계 16) — 예제는 모두 가짜 ─────────────────────────

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const MIGRATIONS = {
  core: path.join(ROOT, 'apps', 'api', 'src', 'migrations', 'core'),
  media: path.join(ROOT, 'modules', 'media', 'backend', 'migrations'),
};
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';

const watch = (text: string, extra: Partial<Parameters<typeof interpretWatch>[1]> = {}) => {
  const r = interpretWatch(text, { kind: 'series', aired: [], upcoming: [], ...extra });
  return { entries: r.entries.map((e) => [e.label, e.status, e.runs.length] as const), raw: r.entries, codes: r.notes.map((n) => n.code) };
};
const names = (text: string) => parseEntryNames(text).refs;

describe('원문 읽기 규칙', () => {
  it('"2기까지 완주, 3기 대기" → 완료와 대기를 둘 다 남긴다', () => {
    expect(watch('2기까지 완주, 3기 대기').entries).toEqual([
      ['1기', 'completed', 1],
      ['2기', 'completed', 1],
      ['3기', 'waiting_sequel', 0],
    ]);
  });

  it('원문에 없는 날짜·화수는 미상(null)', () => {
    const [e] = watch('1기 시청 완료').raw;
    expect(e).toMatchObject({ totalEpisodes: null, uncertain: false });
    expect(e!.runs).toEqual([{ status: 'completed', startedOn: null, finishedOn: null, lastEpisode: null, memo: null }]);
  });

  it('"N회차"는 숫자로 바꾸지 않고 원문을 메모로, 숫자로 적힌 회차만 센다', () => {
    const n = watch('1기 완주 (N회차 다시 봄)');
    expect(n.entries).toEqual([['1기', 'completed', 1]]);
    expect(n.raw[0]!.runs[0]!.memo).toContain('N회차');
    expect(n.codes).toEqual(['repeat_unknown']);
    expect(watch('1기 :: 2회차 시청').entries).toEqual([['1기', 'completed', 2]]);
  });

  it('한 줄에 여러 시즌을 적어도 하나도 빠뜨리지 않는다', () => {
    const r = watch('1기 :: 시청 완료 / 2기 :: 일부만 시청');
    expect(r.entries).toEqual([['1기', 'completed', 1], ['2기', 'on_hold', 1]]);
    expect(r.codes).toEqual(['partial']);
  });

  it('방영이 끝났다는 말은 본 것이 아니다', () => {
    const r = watch('1기 방영 종료 / 2기 제작 결정');
    expect(r.entries).toEqual([['1기', 'planned', 0], ['2기', 'waiting_sequel', 0]]);
    expect(r.raw[0]!.uncertain).toBe(true);
    expect(r.codes).toContain('status_unknown');
  });

  it('뜻을 모르면 지어내지 않고 원문을 미해석으로', () => {
    const r = interpretWatch('글쎄 어땠더라', { kind: 'series', aired: [], upcoming: [] });
    expect(r.entries).toMatchObject([{ status: 'planned', uncertain: true, runs: [] }]);
    expect(r.entries[0]!.memo).toContain('글쎄 어땠더라'); // 가져온 뒤에도 까닭이 보이게
    expect(r.notes).toContainEqual({ level: 'unresolved', code: 'status_unknown', text: '글쎄 어땠더라' });
  });

  it('연도가 없는 날짜는 회차마다 미상으로 두고 원문을 남긴다', () => {
    const r = interpretWatch('03. 02 시사회\n2025. 04. 05 재관람', { kind: 'movie', aired: [], upcoming: [] });
    expect(r.entries[0]!.runs.map((x) => [x.finishedOn, x.memo])).toEqual([
      [null, '03. 02 시사회'],
      ['2025-04-05', '2025. 04. 05 재관람'],
    ]);
    expect(r.notes.map((n) => n.code)).toEqual(['date_no_year']);
  });

  it('본 화수가 비어 있으면 표시하고, 전체 화수를 모르면 완료로 보지 않는다', () => {
    expect(watch('방영 종료 (12화 완결) / 3 ~ 12화 시청 완료')).toMatchObject({ entries: [['1기', 'completed', 1]], codes: ['gaps'] });
    expect(watch('1기 5~7화 시청 완료')).toMatchObject({ entries: [['1기', 'on_hold', 1]], codes: ['partial'] });
  });

  it('후속작 이야기는 지금 시즌의 상태가 아니다', () => {
    expect(watch('Another Story 시청 완료 / 후속작 나오면 시청 예정').entries).toEqual([
      ['Another Story', 'completed', 1],
      ['속편', 'waiting_sequel', 0],
    ]);
  });

  it('날짜 형식', () => {
    expect(['2025년 3월 7일', '2025. 03. 07', '2025-03-07', 'March 7, 2025', '2025/3/7 오후 3:00'].map(parseDate)).toEqual(Array(5).fill('2025-03-07'));
    expect(['03. 07', '2025년 3월', '2025년 13월 40일', '2025-02-30', '언젠가'].map(parseDate)).toEqual(Array(5).fill(null));
  });

  it('항목 이름', () => {
    expect(names('1 ~ 2기, OAD1~2').map((r) => r.label)).toEqual(['1기', '2기', 'OAD 1', 'OAD 2']);
    expect(names('극장판 하늘편 제 2장, 제 3장').map((r) => [r.entryType, r.title])).toEqual([['movie', '하늘편 제 2장'], ['movie', '하늘편 제 3장']]);
  });

  it('소장: 수량이 적힌 것만 세고, 예정은 미보유로', () => {
    const of = (t: string) => interpretOwned('paper_book', t).items.map((o) => [o.label, o.quantity, o.owned]);
    expect(of('✅│소설 보유 / 만화 1~3권 보유')).toEqual([['소설', null, true], ['만화 1~3권', 3, true]]);
    expect(of('🏷️│구매 예정')).toEqual([[null, null, false]]);
    expect(of('❌│총 10권 중 0권 구매')).toEqual([]);
  });

  it('제목·목록 제목', () => {
    expect(parseTitles('별빛 우체국 (星あかり郵便局 / Starlight Post)')).toEqual({ titleKo: '별빛 우체국', titleJa: '星あかり郵便局', titleEn: 'Starlight Post', aliases: [] });
    expect(titleKeys(parseTitles('고양이 탐정단 시리즈'))).toEqual(titleKeys(parseTitles('고양이탐정단')));
    expect(['시청 예정', '시청 보류', '작성 제외 목록', '도서 목록', '공지'].map(listIntent)).toEqual(['planned', 'on_hold', 'excluded', 'book', null]);
  });
});

describe('파일 읽기', () => {
  it('조각 ZIP·BOM·데이터베이스·행 페이지를 읽는다', () => {
    const ex = readNotionExport(fakeNotionExport());
    expect(ex.pages.map((p) => p.title)).toEqual(['가짜 시청 기록', '잡담']);
    expect(ex.pages[0]!.id).toBe(PAGE_ID);
    expect(ex.databases.map((d) => [d.title, d.rows.length])).toEqual([['애니 기록', 4], ['가짜 도서 DB', 2]]);
    expect(ex.databases[0]!.rows.map((r) => r.pageId)).toEqual(ROW_IDS);
    expect(ex.databases[0]!.rows[0]!.body).toContain('둘째 문단.');
  });

  it('가져올 수 없는 것도 빠뜨리지 않고 알린다', () => {
    const { unsupported } = readRecords(readNotionExport(fakeNotionExport()));
    expect(unsupported.map((u) => [u.reason, u.count])).toEqual([
      ['excluded', 1],
      ['book', 1],
      ['section', 1],
      ['section', 1],
      ['page', 1],
      ['empty_rows', 1],
      ['book_database', 1],
      ['attachments', 1],
    ]);
  });

  it('CSV 행: 하위 페이지 본문은 후기, 숫자 회차·날짜, 틀린 날짜는 미상', () => {
    const { records } = readRecords(readNotionExport(fakeNotionExport()));
    const row = (id: string) => records.find((r) => r.sourceRef === `notion:${id}`)!;
    const second = row(ROW_IDS[0]!);
    expect(second.reviews.map((r) => r.key)).toEqual(['review', 'page']);
    expect(second.entries).toMatchObject([{ key: 'season:2', totalEpisodes: 12, status: 'completed' }]);
    expect(second.entries[0]!.runs.map((r) => [r.startedOn, r.finishedOn])).toEqual([[null, null], ['2025-01-03', '2025-02-01']]);
    const third = row(ROW_IDS[1]!);
    expect(third.entries[0]!.runs).toEqual([{ status: 'watching', startedOn: null, finishedOn: null, lastEpisode: 5, memo: 'N회차' }]);
    expect(third.notes.map((n) => n.code).sort()).toEqual(['bad_date', 'repeat_unknown']);
  });

  it('HTML 내보내기·다른 파일·깨진 ZIP 은 까닭과 함께 거절', () => {
    const code = (buf: Buffer) => {
      try {
        readNotionExport(buf);
        return null;
      } catch (err) {
        return (err as { code: string }).code;
      }
    };
    expect(code(makeZip({ 'a.html': '<p>x</p>' }))).toBe('HTML_EXPORT');
    expect(code(makeZip({ 'a.txt': 'x' }))).toBe('NO_NOTION_FILES');
    expect(code(Buffer.from('not a zip'))).toBe('NOT_ZIP');
    const good = makeZip({ 'a.md': '# x\n' });
    expect(code(good.subarray(0, good.length - 30))).toBe('NOT_ZIP');
  });

  it('부풀린 ZIP 은 한도에서 멈춘다', () => {
    const [entry] = readZip(makeZip({ 'big.md': Buffer.alloc(5_000_000) }));
    expect(() => entry!.read({ left: 1_000_000 })).toThrowError(expect.objectContaining({ code: 'ZIP_TOO_LARGE' }) as Error);
  });
});

// ── DB 시나리오: SQLite·PostgreSQL(PGlite) 같은 결과 ─────────────────────

const byTitle = (p: ImportPreview, title: string, origin?: string): ImportPreviewItem =>
  p.items.find((i) => (i.titleKo ?? i.titleEn) === title && (!origin || i.origin === origin))!;
const selected = (p: ImportPreview): string[] => p.items.filter((i) => i.selected).map((i) => i.key);
const tally = (r: ImportApplyResult) => [r.created, r.updated, r.kept, r.skipped, r.reviewsKept];

async function scenario(db: DbProvider) {
  const media = new MediaService(db, null);
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const svc = new ImportService(db, () => (clock += 1000));
  const totals = async (user = USER) => {
    const works = await media.listWorks(user);
    return [works.length, works.reduce((n, w) => n + w.entries.length, 0), works.reduce((n, w) => n + w.reviewCount, 0)];
  };

  // ── 미리보기는 DB 를 바꾸지 않는다 ──
  const first = await svc.preview(USER, fakeNotionExport(), 'fake.zip');
  expect(await totals()).toEqual([0, 0, 0]);
  expect(first.counts).toMatchObject({ total: 11, new: 9, duplicate: 2, conflict: 0, unchanged: 0 });
  // 제목만 같은 것은 합치지 않고 후보로, 처음부터 고르지 않음
  expect(first.items.filter((i) => i.classification === 'duplicate').map((i) => [i.titleKo, i.origin, i.selected, i.matches.length])).toEqual([
    ['모래시계 기사', 'database', false, 1],
    ['고양이 탐정단 시리즈', 'list', false, 1],
  ]);
  // 시즌이 다른 행·극장판은 후보도 아니다
  for (const t of ['파도 소리 2기', '파도 소리 3기', '별빛 우체국', '별빛 우체국 극장판']) expect(byTitle(first, t).classification).toBe('new');
  expect(byTitle(first, '구름 위 정원').raw).toContain('잘 모르겠음');

  // ── 고른 것만 ──
  const post = byTitle(first, '별빛 우체국');
  const one = await svc.apply(USER, first.importId, [post.key]);
  expect(tally(one)).toEqual([1, 0, 0, 10, 0]);
  expect(await totals()).toEqual([1, 3, 1]);
  const postId = one.items[0]!.workId!;
  const made = (await media.getWork(USER, postId))!;
  expect(made.entries.map((e) => [e.label, e.status, e.runs.length])).toEqual([['1기', 'completed', 1], ['2기', 'completed', 1], ['3기', 'waiting_sequel', 0]]);
  expect(made.owned.map((o) => [o.itemType, o.quantity, o.entryId === made.entries[0]!.id])).toEqual([['episodes', null, true], ['paper_book', 3, false]]);
  expect(made.links.map((l) => [l.linkType, l.label, l.version])).toEqual([['wiki', '나무위키', null], ['ott', '가짜티비', '자막'], ['ott', '가짜티비', '더빙']]);
  expect(made.reviews[0]).toMatchObject({ body: '편지를 배달하는 장면이 오래 남았다.\n마지막 화가 특히 좋았다.', userEditedAt: null });
  expect((await media.listCategories(USER)).map((c) => c.name)).toEqual(['TOP Pick', 'Middle Pick', 'HOT']);

  // ── 나머지 신규 (같은 미리보기로 두 번·동시에 눌러도 한 번만) ──
  const rest = await Promise.all([svc.apply(USER, first.importId, selected(first)), svc.apply(USER, first.importId, selected(first))]);
  expect(rest.map((r) => r.created)).toEqual([8, 0]);
  expect(rest[1]!.historyId).toBeNull();
  const after = await totals();
  expect(after[0]).toBe(9);

  // ── 같은 파일을 다시: 늘지 않는다 ──
  const again = await svc.preview(USER, fakeNotionExport(), 'fake.zip');
  expect(again.counts).toMatchObject({ new: 0, duplicate: 2, conflict: 0, unchanged: 9 });
  expect(selected(again)).toEqual([]);
  expect(tally(await svc.apply(USER, again.importId, again.items.filter((i) => i.classification === 'unchanged').map((i) => i.key)))).toEqual([0, 0, 0, 11, 0]);
  expect(await totals()).toEqual(after);

  // 중복 후보를 직접 고르면 따로 만든다 (합치지 않음). 그 뒤에는 이것도 "이미 가져옴"
  const dup = byTitle(again, '모래시계 기사', 'database');
  expect(tally(await svc.apply(USER, again.importId, [dup.key]))).toEqual([1, 0, 0, 10, 0]);
  expect((await media.listWorks(USER, { q: '모래시계 기사' })).length).toBe(2);
  expect((await svc.preview(USER, fakeNotionExport(), 'fake.zip')).counts).toMatchObject({ duplicate: 1, unchanged: 10 });

  // ── 노션에서 후기를 고침: 앱에서 안 고친 후기는 바꾸고, 새 시즌은 넣는다 ──
  const v2 = { review: '노션에서 고친 후기입니다. 다시 보니 더 좋았다.', status: '3기까지 완주, 4기 대기' };
  const changed = await svc.preview(USER, fakeNotionExport(v2), 'fake.zip');
  expect(changed.counts).toMatchObject({ conflict: 1 });
  const conflict = byTitle(changed, '별빛 우체국');
  expect(conflict.selected).toBe(false);
  expect(conflict.changes.map((c) => [c.field, c.label, c.action, c.reason])).toEqual([
    ['review', null, 'update', null],
    ['entry_status', '3기', 'keep', 'app_record'],
    ['entry', '4기', 'add', null],
  ]);
  expect(tally(await svc.apply(USER, changed.importId, [conflict.key]))).toEqual([0, 1, 0, 10, 0]);
  let work = (await media.getWork(USER, postId))!;
  expect(work.reviews.map((r) => [r.body, r.userEditedAt])).toEqual([[v2.review, null]]);
  expect(work.entries.map((e) => [e.label, e.status])).toEqual([['1기', 'completed'], ['2기', 'completed'], ['3기', 'waiting_sequel'], ['4기', 'waiting_sequel']]);

  // ── 앱에서 고친 후기는 덮어쓰지 않고, 지운 항목은 다시 만들지 않는다 ──
  await media.updateReview(USER, work.reviews[0]!.id, { body: '앱에서 내가 고친 후기' });
  await media.deleteEntry(USER, work.entries[3]!.id);
  const v3 = { ...v2, review: '노션에서 또 고친 후기입니다. 이번에는 길게 적었다.' };
  const third = await svc.preview(USER, fakeNotionExport(v3), 'fake.zip');
  const kept = byTitle(third, '별빛 우체국');
  expect(kept.changes.filter((c) => c.field !== 'entry_status').map((c) => [c.field, c.action, c.reason])).toEqual([
    ['review', 'keep', 'edited'],
    ['entry', 'keep', 'deleted'],
  ]);
  expect(tally(await svc.apply(USER, third.importId, [kept.key]))).toEqual([0, 0, 1, 10, 1]);
  work = (await media.getWork(USER, postId))!;
  expect(work.reviews.map((r) => r.body)).toEqual(['앱에서 내가 고친 후기']);
  expect(work.entries.length).toBe(3);

  // 링크만 바뀐 것도 알린다 (앱의 것은 그대로)
  const link = byTitle(await svc.preview(USER, fakeNotionExport({ ...v3, wiki: 'https://wiki.example.test/moved' }), 'fake.zip'), '별빛 우체국');
  expect(link.changes.map((c) => [c.field, c.action])).toContainEqual(['other', 'keep']);

  // 하위 페이지 본문만 바뀐 행도 충돌
  const row = byTitle(await svc.preview(USER, fakeNotionExport({ ...v3, rowBody: '하위 페이지에서 고친 후기' }), 'fake.zip'), '파도 소리 2기');
  expect(row).toMatchObject({ classification: 'conflict', changes: [{ field: 'review', action: 'update', incoming: '하위 페이지에서 고친 후기' }] });

  // ── 앱에서 지운 작품: 다시 넣을지 물어본다 (처음부터 고르지 않음) ──
  await media.deleteWork(USER, postId);
  const gone = byTitle(await svc.preview(USER, fakeNotionExport(v3), 'fake.zip'), '별빛 우체국');
  expect(gone).toMatchObject({ classification: 'new', importedBefore: true, selected: false });

  // ── 직접 적은 작품과 제목이 같으면 후보 ──
  await media.createWork(OTHER, { kind: 'series', titleKo: '손으로 적은 것', aliases: ['별빛우체국'] });
  const other = await svc.preview(OTHER, fakeNotionExport(), 'fake.zip');
  expect(byTitle(other, '별빛 우체국')).toMatchObject({ classification: 'duplicate', matches: [{ title: '손으로 적은 것' }] });
  // 다른 사용자의 미리보기·이력은 쓸 수 없다
  await expect(svc.apply(USER, other.importId, ['0'])).rejects.toMatchObject({ code: 'IMPORT_EXPIRED' });
  const history = await svc.history(USER);
  expect(await svc.history(OTHER)).toEqual([]);
  expect(await svc.historyItems(OTHER, history[0]!.id)).toBeNull();
  const items = (await svc.historyItems(USER, history[history.length - 1]!.id))!;
  expect(items).toMatchObject([{ title: '별빛 우체국', result: 'created', workId: null }]);
  expect(items[0]!.raw).toContain('2기까지 완주, 3기 대기');

  // ── 만료 ──
  clock += 31 * 60 * 1000;
  await expect(svc.apply(OTHER, other.importId, ['0'])).rejects.toSatisfy((e: unknown) => e instanceof MediaError && e.status === 410);

  return { counts: first.counts, history: history.map((h) => [h.created, h.updated, h.kept, h.skipped]), totals: await totals() };
}

describe('가져오기 시나리오', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-import-'));
  let sqlite: SqliteProvider;
  let pgdb: DbProvider;
  let pg: Awaited<ReturnType<typeof createTestPg>>;
  const results: unknown[] = [];

  async function migrate(db: DbProvider): Promise<void> {
    for (const [mod, dir] of Object.entries(MIGRATIONS)) await new FileMigrationRunner(db, mod, dir).run();
  }

  beforeAll(async () => {
    sqlite = new SqliteProvider({ connectionString: path.join(tmp, 'import.db') });
    await sqlite.connect();
    await migrate(sqlite);
    pg = await createTestPg();
    pgdb = pgliteProvider(pg);
    await pgdb.connect();
    await migrate(pgdb);
  }, 60_000);
  afterAll(async () => {
    await sqlite.disconnect();
    await pg.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('SQLite', async () => void results.push(await scenario(sqlite)));
  it('PostgreSQL (PGlite)', async () => void results.push(await scenario(pgdb)));
  it('두 DB 결과가 같다', () => expect(results[0]).toEqual(results[1]));

  it('저장하다 실패하면 하나도 남기지 않는다', async () => {
    const user = '0b6f1b9e-7777-4222-8333-444455556666';
    const failing = new Proxy(sqlite as DbProvider, {
      get(target, prop) {
        if (prop !== 'transaction') {
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        }
        return (fn: (tx: DbProvider) => Promise<unknown>) =>
          target.transaction(async (tx) => {
            await fn(tx);
            throw new Error('fake failure');
          });
      },
    });
    const svc = new ImportService(failing);
    const p = await svc.preview(user, fakeNotionExport(), 'fake.zip');
    await expect(svc.apply(user, p.importId, selected(p))).rejects.toThrow('fake failure');
    expect(await new MediaService(sqlite, null).listWorks(user)).toEqual([]);
    expect(await svc.history(user)).toEqual([]);
  });
});
