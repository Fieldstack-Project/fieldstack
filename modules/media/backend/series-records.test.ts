import { describe, expect, it } from 'vitest';

import type { MediaEntry } from '../types/index.js';
import { entryFor, isMovieEntry, reachedEnd, seriesProgress, type SeriesItem } from '../types/series.js';
import { mergeSeries, type MergedItem, type SeriesRow } from './info/series-merge.js';
import { autoPairs, type PairEntry } from './info/series-records.js';

// ── 시리즈 구성과 시청 기록 잇기의 규칙 (순수 함수) ─────────────────────────────

let n = 0;
const row = (provider: SeriesRow['provider'], externalId: string, over: Partial<SeriesRow> = {}): SeriesRow => ({
  id: `r${++n}`, provider, externalId, type: 'tv', relation: null, title: externalId, titleLocal: null, originalTitle: null, releaseDate: null, episodes: null, posterRef: null, sameAs: [], ...over,
});
const season = (num: number, date: string | null, episodes: number | null = 13) => row('tmdb', `season:1:${num}`, { type: num === 0 ? 'special' : 'season', title: num === 0 ? '스페셜' : `시즌 ${num}`, releaseDate: date, episodes });
const film = (id: number, title: string, date: string, originalTitle: string | null = null) => row('tmdb', `movie:${id}`, { type: 'movie', title, originalTitle, releaseDate: date });
const items = (...rows: SeriesRow[]): MergedItem[] => mergeSeries(rows, 'tmdb:tv:1', 'ko');

const entry = (id: string, entryType: PairEntry['entryType'], over: Partial<PairEntry> = {}): PairEntry => ({ id, entryType, seqNumber: null, label: null, title: null, totalEpisodes: null, ...over });
const s = (num: number, over: Partial<PairEntry> = {}) => entry(`s${num}`, 'season', { seqNumber: num, label: `${num}기`, ...over });
const pairs = (list: MergedItem[], entries: PairEntry[], kind: 'series' | 'movie' = 'series', titles = ['별의 노래']) =>
  Object.fromEntries([...autoPairs(list, entries, { kind, titles })].map(([id, item]) => [id, item.keys[0]]));

describe('시즌 번호', () => {
  const numbers = (list: MergedItem[]) => list.map((i) => i.seasonNumber);
  it('TMDB 의 시즌 번호, 없으면 제목에 적힌 번호, 번호 없는 첫 본편은 1', () => {
    expect(numbers(items(season(1, '2020-01-01'), season(2, '2021-01-01'), season(0, '2019-01-01')))).toEqual([1, 2, null]);
    expect(
      numbers(
        items(
          row('mal', '10', { title: 'Star', releaseDate: '2020-01-01' }),
          row('mal', '11', { title: 'Star 2nd Season', originalTitle: '星 第2期', releaseDate: '2021-01-01' }),
          row('mal', '12', { title: 'Star Season 3', releaseDate: '2022-01-01' }),
          row('mal', '13', { title: 'Star: Another Story', releaseDate: '2023-01-01' }),
          row('mal', '14', { title: 'Star Side 2nd Season', relation: 'side_story', releaseDate: '2024-01-01' }),
        ),
      ),
    ).toEqual([1, 2, 3, null, null]);
  });
  it('제목마다 번호가 다르면 모르는 것으로', () => {
    expect(numbers(items(row('mal', '9', { title: 'Star', releaseDate: '2019-01-01' }), row('mal', '10', { title: 'Star 2nd Season', titleLocal: '별 3기', releaseDate: '2020-01-01' })))).toEqual([1, null]);
  });
});

describe('저절로 잇기', () => {
  const three = items(season(0, '2019-01-01', 5), season(1, '2020-01-01'), season(2, '2021-01-01'), season(3, '2022-01-01'));
  it('시즌은 번호로', () => {
    expect(pairs(three, [s(1), s(3), entry('x', 'season')])).toEqual({ s1: 'tmdb:season:1:1', s3: 'tmdb:season:1:3' });
  });
  it('적어 둔 화수가 다르거나, 같은 번호가 둘이면 잇지 않는다', () => {
    expect(pairs(three, [s(1, { totalEpisodes: 12 }), s(2, { totalEpisodes: 13 })])).toEqual({ s2: 'tmdb:season:1:2' });
    expect(pairs(three, [s(1), { ...s(1), id: 'again' }])).toEqual({});
  });
  it('공급자와 시즌을 나누는 법이 다르면 잇지 않는다', () => {
    // TMDB 는 한 시즌으로 묶었는데 나는 3기까지 적음
    expect(pairs(items(season(1, '2020-01-01', 39)), [s(1), s(2), s(3)])).toEqual({});
    // 같은 날 시작한, 화수가 다른 작품이 따로 있음 (분할 방영)
    expect(pairs(items(season(1, '2020-01-01', 24), row('mal', '10', { title: 'Star', releaseDate: '2020-01-01', episodes: 12 })), [s(1)])).toEqual({});
  });
  it('극장판은 제목이 그 작품에만 맞을 때', () => {
    const films = items(film(1, '극장판 별의 노래 ~맹세의 피날레~', '2020-01-01'), film(2, '극장판 별의 노래 ~시작의 멜로디~', '2021-01-01'), film(3, '파랑새', '2022-01-01', '青い鳥'));
    const movie = (id: string, title: string | null, label = '극장판') => entry(id, 'movie', { title, label });
    expect(pairs(films, [movie('a', '맹세의 피날레'), movie('b', '파랑새'), movie('c', null)])).toEqual({ a: 'tmdb:movie:1', b: 'tmdb:movie:3' });
    // 두 작품에 다 들어 있는 말, 작품 이름뿐, 두 항목이 같은 작품
    expect(pairs(films, [movie('a', '극장판 별의 노래'), movie('b', '별의 노래')])).toEqual({});
    expect(pairs(films, [movie('a', '파랑새'), movie('b', '青い鳥')])).toEqual({});
    // 짧은 말은 똑같을 때만, 종류가 다르면 안 됨
    expect(pairs(films, [movie('a', '피날레')])).toEqual({});
    expect(pairs(films, [entry('o', 'ova', { title: '파랑새' })])).toEqual({});
  });
  it('영화 작품은 항목 하나면 연결한 영화 자신과', () => {
    const list = mergeSeries([film(1, '첫 영화', '2020-01-01'), film(2, '둘째 영화', '2021-01-01')], 'tmdb:movie:2', 'ko');
    expect(pairs(list, [entry('m', 'movie', { label: '영화' })], 'movie')).toEqual({ m: 'tmdb:movie:2' });
    expect(pairs(list, [entry('m', 'movie', { label: '영화' }), entry('k', 'movie', { label: '영화' })], 'movie')).toEqual({});
  });
  it('같은 해의 극장판도 개봉일이 다르면 Wikidata 것이 따로 보인다', () => {
    const list = items(film(1, '전편', '2026-04-24'), row('wikidata', 'Q1', { type: 'movie', title: '후편', releaseDate: '2026-09-11' }));
    expect(list.map((i) => i.title)).toEqual(['전편', '후편']);
  });
});

describe('진행', () => {
  const e = (id: string, over: Partial<MediaEntry> & { ep?: number | null; run?: 'watching' | 'completed' } = {}): MediaEntry => {
    const { ep, run, ...rest } = over;
    return {
      id, entryType: 'season', totalEpisodes: null, status: 'planned', completedCount: 0, series: { episodes: 13, byUser: false },
      runs: run ? [{ status: run, lastEpisode: ep ?? null }] : [], ...rest,
    } as MediaEntry;
  };
  const card = (type: SeriesItem['type'], entryIds: string[], over: Partial<SeriesItem> = {}): SeriesItem =>
    ({ id: `${type}${entryIds.join()}`, type, relation: null, year: 2020, episodes: type === 'movie' ? null : 13, entryIds, ...over }) as SeriesItem;

  it('시즌·회차·극장판을 센다', () => {
    const cards = [card('season', ['a']), card('season', ['b']), card('season', ['c']), card('special', []), card('tv', [], { relation: 'sequel' }), card('movie', ['m']), card('movie', []), card('movie', [], { year: 2030 })];
    const list = [e('a', { status: 'completed', completedCount: 1, run: 'completed' }), e('b', { status: 'watching', run: 'watching', ep: 5 }), e('c'), e('m', { entryType: 'movie', status: 'completed', completedCount: 1 })];
    expect(seriesProgress(cards, list, 2026)).toEqual({ seasons: { total: 3, done: 1 }, episodes: { total: 39, watched: 18, skipped: 0 }, movies: { total: 2, done: 1 } });
  });
  it('이은 기록이 없으면 보이지 않고, 회차를 모르는 시즌이 있으면 본 화수만', () => {
    expect(seriesProgress([card('season', [])], [], 2026)).toBeNull();
    const cards = [card('season', ['a']), card('season', ['b'], { episodes: null }), card('season', [], { episodes: null })];
    const list = [e('a', { status: 'waiting_sequel', completedCount: 1, run: 'completed' }), e('b', { status: 'watching', run: 'watching', ep: 4, series: { episodes: null, byUser: true } })];
    expect(seriesProgress(cards, list, 2026)).toEqual({ seasons: { total: 2, done: 1 }, episodes: { total: null, watched: 17, skipped: 0 }, movies: { total: 0, done: 0 } });
  });
  it('한 시즌을 둘로 나눠 적었으면 둘 다 끝나야 완료, 화수는 더하되 전체를 넘지 않게', () => {
    const list = [e('a', { status: 'completed', completedCount: 1, run: 'completed', ep: 12, totalEpisodes: 12 }), e('b', { status: 'watching', run: 'watching', ep: 3 })];
    expect(seriesProgress([card('season', ['a', 'b'])], list, 2026)).toMatchObject({ seasons: { total: 1, done: 0 }, episodes: { total: 13, watched: 13 } });
  });
  it('완료로 바꿀지 묻는 것은 받은 전체 회차까지 본 때만', () => {
    expect(reachedEnd(e('a', { status: 'watching', run: 'watching', ep: 13 }))).toBe(true);
    expect(reachedEnd(e('a', { status: 'watching', run: 'watching', ep: 12 }))).toBe(false);
    expect(reachedEnd(e('a', { status: 'completed', run: 'completed', ep: 13 }))).toBe(false);
    expect(reachedEnd(e('a', { status: 'watching', run: 'watching', ep: 13, totalEpisodes: 26 }))).toBe(false); // 적어 둔 값이 먼저
    expect(reachedEnd(e('a', { status: 'watching', run: 'watching', ep: 13, series: null }))).toBe(false);
  });
  it('기록 추가로 만들 항목, 화수를 적은 극장판은 화수로', () => {
    expect(entryFor({ type: 'season', seasonNumber: 2, title: '시즌 2' })).toEqual({ entryType: 'season', seqNumber: 2, title: null });
    expect(entryFor({ type: 'movie', seasonNumber: null, title: '극장판' })).toEqual({ entryType: 'movie', seqNumber: null, title: '극장판' });
    expect([null, 1, 3].map((totalEpisodes) => isMovieEntry({ entryType: 'movie', totalEpisodes }))).toEqual([true, true, false]);
  });
});
