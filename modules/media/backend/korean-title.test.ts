import { describe, expect, it } from 'vitest';

import type { InfoCandidate } from '../types/info';
import { koreanFromTmdb, koreanFromWikidata, type MalWork } from './info/korean-title';

const work: MalWork = { malId: '1', kind: 'tv', originalTitle: 'ニセ星の歌', year: 2020 };
const tmdb = (over: Partial<InfoCandidate> = {}): InfoCandidate => ({
  provider: 'tmdb', kind: 'tv', format: null, externalId: '10', title: '가짜 별의 노래', titleLocal: null, titleLocalFrom: null, originalTitle: 'ニセ星の歌',
  year: 2020, overview: null, isAnimation: true, poster: null, seasons: null, episodes: null, ...over,
});

describe('MyAnimeList 작품의 한국어 제목', () => {
  it('TMDB: 원제·연도·종류가 같은 애니가 하나뿐일 때만', () => {
    expect(koreanFromTmdb(work, [tmdb(), tmdb({ externalId: '11', year: 1999, title: '옛 노래' })])).toBe('가짜 별의 노래');
    for (const over of [{ year: 2021 }, { year: null }, { kind: 'movie' as const }, { isAnimation: false }, { originalTitle: 'ニセ星の歌 第2期' }, { originalTitle: null }, { title: 'ニセ星の歌' }]) {
      expect(koreanFromTmdb(work, [tmdb(over)]), JSON.stringify(over)).toBe(null);
    }
    expect(koreanFromTmdb(work, [tmdb(), tmdb({ externalId: '11', title: '다른 노래' })])).toBe(null);
    expect(koreanFromTmdb({ ...work, originalTitle: null }, [tmdb({ originalTitle: null })])).toBe(null);
  });

  it('Wikidata: 항목이 여럿이면 한국어 이름이 있는 것', () => {
    expect(koreanFromWikidata(work, [{ ko: null, ja: 'ニセ星の歌', malIds: ['1'] }, { ko: '가짜 별', ja: 'ニセ星', malIds: ['1'] }])).toBe('가짜 별');
    expect(koreanFromWikidata(work, [{ ko: 'Fake Star', ja: 'ニセ星の歌', malIds: ['1'] }])).toBe(null);
    expect(koreanFromWikidata(work, [{ ko: '남의 것', ja: '他', malIds: ['2'] }])).toBe(null);
  });

  it('Wikidata: 번호가 여러 개인 항목은 원제가 같을 때만 (다른 편의 이름을 붙이지 않게)', () => {
    const item = { ko: '가짜 별: 유곽 편', ja: 'ニセ星 遊郭編', malIds: ['1', '2'] };
    expect(koreanFromWikidata({ ...work, originalTitle: 'ニセ星 遊郭編' }, [item])).toBe('가짜 별: 유곽 편');
    expect(koreanFromWikidata({ ...work, originalTitle: 'ニセ星 列車編' }, [item])).toBe(null);
  });
});
