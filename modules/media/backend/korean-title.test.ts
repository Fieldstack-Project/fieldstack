import { describe, expect, it } from 'vitest';

import { koreanFromWikidata, type MalWork } from './info/korean-title';

const work: MalWork = { malId: '1', originalTitle: 'ニセ星の歌' };

describe('MyAnimeList 작품의 한국어 제목', () => {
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
