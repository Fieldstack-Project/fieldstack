import { describe, expect, it } from 'vitest';

import { detailLayout } from '../frontend/detailLayout';
import type { MediaWorkDetail } from '../types/index';

// ── 작품 상세의 넓은 화면 배치 — 두 칸의 빈 자리를 도서·소장·링크로 채우기 ─────────

const many = <T>(n: number): T[] => Array.from({ length: n }, () => ({}) as T);
const services = (n: number) => Array.from({ length: n }, (_, id) => ({ id, name: `가짜 ${id}`, logo: null }));

function work(entries: number, o: { linked?: boolean; books?: number; owned?: number; links?: number; services?: number } = {}): MediaWorkDetail {
  const region = (code: string) => ({ region: code, link: null, flatrate: services(o.services ?? 6), rent: [], buy: services(2) });
  return {
    entries: many(entries),
    memo: null,
    books: many(o.books ?? 1),
    owned: many(o.owned ?? 0),
    links: Array.from({ length: o.links ?? 2 }, () => ({ url: 'https://example.test/' })),
    info:
      o.linked === false
        ? null
        : { provider: 'tmdb', expired: false, overview: '가'.repeat(200), watch: { fetchedAt: '', regions: [region('KR'), region('JP')], pending: [] } },
  } as unknown as MediaWorkDetail;
}

describe('작품 상세 배치', () => {
  it('도서·소장·링크는 어디로 가든 한 번씩만 나온다', () => {
    for (const linked of [true, false])
      for (const column of [555, 660, 770])
        for (const n of [0, 1, 2, 4, 5, 6, 20]) {
          const l = detailLayout(work(n, { linked }), column);
          expect([...l.left, ...l.right, ...l.below].sort()).toEqual(['books', 'links', 'owned']);
        }
  });
  it('시청 기록이 적으면 왼쪽을, 많으면 오른쪽을 채운다', () => {
    expect(detailLayout(work(1), 555).left).toEqual(['books', 'owned', 'links']);
    expect(detailLayout(work(3, { services: 2 }), 770)).toMatchObject({ wideWatch: false, left: [], right: ['books', 'owned', 'links'] });
  });
  it('좁은 칸에서는 나라 칸이 위아래로 쌓여 오른쪽이 길어진다', () => {
    const filled = (column: number) => detailLayout(work(2, { services: 2 }), column).left.length;
    expect(filled(555)).toBeGreaterThan(filled(770));
  });
  it('여섯 개부터는 시청 기록을 전체 폭으로 — 왼쪽에는 머리만 남아 다른 것으로 채운다', () => {
    const l = detailLayout(work(6), 660);
    expect(l.wideWatch).toBe(true);
    expect(l.right).toEqual([]);
    expect(l.left.length).toBeGreaterThan(0);
  });
  it('다 채워도 오른쪽이 많이 비면 그보다 적어도 시청 기록을 전체 폭으로', () => {
    expect(detailLayout(work(5, { services: 2 }), 770).wideWatch).toBe(true);
    // 오른쪽이 충분히 길면 그대로 쌓는다
    expect(detailLayout(work(5, { services: 12 }), 555).wideWatch).toBe(false);
  });
  it('넣어도 차이가 줄지 않으면 시리즈 구성 밑으로', () => {
    expect(detailLayout(work(1, { books: 30 }), 660).below).toContain('books');
  });
  it('정보에 연결하지 않았으면 머리를 전체 폭으로 두고 나머지를 오른쪽에 모은다', () => {
    expect(detailLayout(work(2, { linked: false }), 660)).toEqual({ plain: true, wideWatch: false, left: [], right: ['books', 'owned', 'links'], below: [] });
  });
});
