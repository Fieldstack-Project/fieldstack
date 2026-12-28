import { describe, expect, it } from 'vitest';

import { mergeSeries, type SeriesRow } from './info/series-merge.js';

let n = 0;
const row = (provider: SeriesRow['provider'], externalId: string, over: Partial<SeriesRow> = {}): SeriesRow => ({
  id: `r${++n}`, provider, externalId, type: 'tv', relation: null, title: externalId, titleLocal: null, originalTitle: null, releaseDate: null, episodes: null, posterRef: null, sameAs: [], ...over,
});
const keys = (rows: SeriesRow[], root = 'tmdb:tv:1') => mergeSeries(rows, root, 'ko').map((x) => x.keys);

describe('시리즈 구성 묶기', () => {
  it('공개일·종류·화수가 맞고 짝이 하나뿐이면 묶는다', () => {
    const a = row('tmdb', 'season:1:1', { type: 'season', title: '시즌 1', releaseDate: '2020-04-01', episodes: 12, posterRef: 'file:aaaaaaaaaaaa1' });
    const b = row('mal', '10', { title: 'Star', originalTitle: '星', releaseDate: '2020-04-01', episodes: 12, relation: 'sequel' });
    const [item, ...rest] = mergeSeries([a, b], 'mal:10', 'ko');
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ type: 'season', title: '시즌 1', originalTitle: '星', year: 2020, episodes: 12, relation: 'sequel', current: true, posterVersion: 'aaaaaaaaaaa1' });
    expect(item!.links.map((l) => l.url)).toEqual(['https://www.themoviedb.org/tv/1/season/1', 'https://myanimelist.net/anime/10']);
  });

  it('확실하지 않으면 따로 둔다', () => {
    const season = row('tmdb', 'season:1:1', { type: 'season', releaseDate: '2020-04-01', episodes: 24 });
    // 화수가 다름(분할 방영) · 날짜가 하루 다름 · 극장판 · 연도만 앎
    for (const over of [{ episodes: 12 }, { releaseDate: '2020-04-02' }, { type: 'movie' as const }, { releaseDate: '2020' }]) {
      expect(keys([season, row('mal', '10', { releaseDate: '2020-04-01', ...over })])).toHaveLength(2);
    }
    // 같은 날 시작한 것이 둘이면 어느 것인지 모름
    const twins = [row('mal', '10', { releaseDate: '2020-04-01' }), row('mal', '11', { releaseDate: '2020-04-01' })];
    expect(keys([season, ...twins])).toHaveLength(3);
  });

  it('Wikidata 가 알려 준 번호로 묶되, 한 공급자의 두 작품은 묶지 않는다', () => {
    const movie = row('tmdb', 'movie:5', { type: 'movie', releaseDate: '2021-01-01' });
    const m = row('mal', '20', { type: 'movie', title: 'Sea', releaseDate: '2021-01-02' });
    const w = row('wikidata', 'Q1', { type: 'movie', title: '바다', sameAs: ['mal:20', 'tmdb:movie:5'] });
    expect(mergeSeries([movie, m, w], 'tmdb:movie:5', 'ko')).toMatchObject([{ keys: ['tmdb:movie:5', 'mal:20', 'wikidata:Q1'], title: '바다', current: true }]);
    const both = row('wikidata', 'Q2', { sameAs: ['mal:20', 'mal:21'] });
    expect(keys([m, row('mal', '21', { type: 'tv' }), both]).map((k) => k.filter((x) => x.startsWith('mal')).length)).toEqual([1, 1]);
  });

  it('포스터 없는 Wikidata 항목은 같은 해·같은 종류가 있으면 뺀다, 영어면 한국어 제목을 앞세우지 않는다', () => {
    const m = row('mal', '30', { title: 'Star', releaseDate: '2020-04-01' });
    expect(keys([m, row('wikidata', 'Q3', { releaseDate: '2020' })])).toEqual([['mal:30']]);
    expect(keys([m, row('wikidata', 'Q3', { releaseDate: '2024' })])).toHaveLength(2);
    const w = row('wikidata', 'Q4', { title: '별', sameAs: ['mal:30'] });
    expect(mergeSeries([m, w], '', 'ko')[0]!.title).toBe('별');
    expect(mergeSeries([m, w], '', 'en')[0]!.title).toBe('Star');
  });

  it('공개 순서대로, 스페셜 시즌과 날짜 모름은 뒤로', () => {
    const rows = [
      row('tmdb', 'season:1:0', { type: 'special', releaseDate: '2010-01-01' }),
      row('tmdb', 'season:1:3', { type: 'season' }),
      row('tmdb', 'season:1:2', { type: 'season', releaseDate: '2021-01-01' }),
      row('tmdb', 'season:1:1', { type: 'season', releaseDate: '2020-01-01' }),
    ];
    expect(keys(rows).flat()).toEqual(['tmdb:season:1:1', 'tmdb:season:1:2', 'tmdb:season:1:3', 'tmdb:season:1:0']);
  });
});
