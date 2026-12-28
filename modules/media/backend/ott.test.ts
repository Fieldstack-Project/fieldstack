import { describe, expect, it } from 'vitest';

import { OTT_SERVICES, linkTo, ottOfService, ottOfUrl, savedLinkOf, type SavedLink } from '../types/ott.js';

const titles = { ko: '가짜 별의 노래', ja: 'ニセ星の歌', en: 'Song of Fake Stars' };
const TMDB = 'https://www.themoviedb.org/tv/1001/watch?locale=KR';
const link = (url: string, over: Partial<SavedLink> = {}): SavedLink => ({ id: url, entryId: null, linkType: 'ott', label: null, url, ...over });
const go = (name: string, region: string, links: SavedLink[] = [], id = 0) => linkTo({ id, name }, region, links, titles, TMDB);

describe('볼 수 있는 곳의 링크', () => {
  it('저장한 주소 → 검색 → 첫 화면 → TMDB 차례', () => {
    const saved = link('https://www.tving.com/contents/P001');
    expect(go('TVING', 'KR', [saved])).toEqual({ url: saved.url, how: 'direct' });
    expect(go('TVING', 'KR')).toEqual({ url: `https://www.tving.com/search?keyword=${encodeURIComponent('가짜 별의 노래')}`, how: 'search' });
    expect(go('Disney Plus', 'KR', [], 337)).toEqual({ url: 'https://www.disneyplus.com/', how: 'home' });
    expect(go('처음 보는 서비스', 'KR')).toEqual({ url: TMDB, how: 'tmdb' });
    expect(linkTo({ id: 0, name: '처음 보는 서비스' }, 'KR', [], titles, null)).toBeNull();
    // 표에 없는 서비스에 직접 넣은 주소
    expect(go('처음 보는 서비스', 'KR', [link('https://ott.example/1', { label: '처음 보는 서비스' })])?.how).toBe('direct');
  });

  it('한국 서비스는 한국어 제목, 일본 서비스는 원제, 여러 나라 서비스는 나라를 따른다', () => {
    expect(go('U-NEXT', 'JP', [], 84)?.url).toBe(`https://video.unext.jp/freeword?query=${encodeURIComponent('ニセ星の歌')}`);
    expect(go('Netflix', 'KR', [], 8)?.url).toContain(encodeURIComponent('가짜 별의 노래'));
    expect(go('Netflix', 'JP', [], 8)?.url).toContain(encodeURIComponent('ニセ星の歌'));
    expect(go('Netflix', 'US', [], 8)?.url).toContain(encodeURIComponent('Song of Fake Stars'));
    expect(go('Amazon Prime Video', 'JP', [], 9)?.url).toMatch(/^https:\/\/www\.amazon\.co\.jp\/s\?i=instant-video&k=/);
    expect(linkTo({ id: 97, name: 'Watcha' }, 'KR', [], { ko: null, ja: 'ニセ', en: null }, TMDB)?.url).toContain(encodeURIComponent('ニセ'));
  });

  it('서비스를 번호나 이름으로 알아본다', () => {
    expect(ottOfService({ id: 356, name: '이름이 바뀜' }, 'KR')?.key).toBe('wavve');
    expect(ottOfService({ id: 0, name: 'dAnime Store Amazon Channel' }, 'JP')?.key).toBe('prime');
    expect(ottOfService({ id: 0, name: 'd Anime Store' }, 'JP')?.key).toBe('danime');
    expect(ottOfService({ id: 15, name: 'Hulu' }, 'JP')?.key).toBe('hulujp');
    expect(ottOfService({ id: 15, name: 'Hulu' }, 'US')).toBeNull();
  });

  it('저장한 주소의 서비스: 작품 페이지만, 비슷한 도메인과 책 주소는 아님', () => {
    expect(ottOfUrl('https://laftel.net/item/1')?.key).toBe('laftel');
    expect(ottOfUrl('https://www.netflix.com/kr/title/1')?.key).toBe('netflix');
    expect(ottOfUrl('https://www.amazon.co.jp/gp/video/detail/B0')?.key).toBe('prime');
    for (const url of ['https://www.netflix.com/', 'https://pedia.watcha.com/ko-KR/contents/a', 'https://notnetflix.com/title/1', 'https://netflix.com.example/title/1', 'https://www.amazon.co.jp/s?k=book', 'https://www.amazon.co.jp/dp/4000000000', '글']) {
      expect(ottOfUrl(url)).toBeNull();
    }
  });

  it('작품 전체의 링크가 항목 링크보다 먼저', () => {
    const [season, whole] = [link('https://laftel.net/item/2', { entryId: 'e1' }), link('https://laftel.net/item/1')];
    const laftel = OTT_SERVICES.find((s) => s.key === 'laftel')!;
    expect(savedLinkOf([season, whole], laftel, '')).toBe(whole);
    expect(savedLinkOf([season], laftel, '')).toBe(season);
  });
});
