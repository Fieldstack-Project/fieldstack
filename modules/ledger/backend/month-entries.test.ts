import { describe, expect, it } from 'vitest';

import { EntryListQuerySchema } from './validation';
import { canGoNext, FETCH_SIZE, fetchAll } from '../frontend/monthEntries';

// 한 달 거래가 한 쪽(예전에는 20건)을 넘어도 화면이 모두 받는지

const server = (n: number) => {
  const all = Array.from({ length: n }, (_, i) => i);
  const pages: number[] = [];
  const fetchPage = async (page: number) => {
    pages.push(page);
    return { items: all.slice((page - 1) * FETCH_SIZE, page * FETCH_SIZE), total: n };
  };
  return { all, pages, fetchPage };
};

describe('다음 달 단추', () => {
  const now = { year: 2026, month: 12 };
  it('이번 달에서 멈추고, 앞날 거래가 있으면 그 달까지 넘어간다', () => {
    expect(canGoNext({ year: 2026, month: 11 }, now, null)).toBe(true);
    expect(canGoNext(now, now, null)).toBe(false);
    expect(canGoNext(now, now, '2026-12-31')).toBe(false);
    expect(canGoNext(now, now, '2027-02-01')).toBe(true);
    expect(canGoNext({ year: 2027, month: 1 }, now, '2027-02-01')).toBe(true);
    expect(canGoNext({ year: 2027, month: 2 }, now, '2027-02-01')).toBe(false);
  });
});

describe('한 달 거래 모두 받기', () => {
  it.each([[0, 1], [21, 1], [100, 1], [101, 2], [250, 3]])('%i건이면 %i번 요청해 모두 받는다', async (n, requests) => {
    const s = server(n);
    expect(await fetchAll(s.fetchPage)).toEqual({ items: s.all, total: n });
    expect(s.pages).toHaveLength(requests);
  });

  it('받는 사이 거래가 지워져 수가 모자라도 끝난다', async () => {
    const r = await fetchAll(async (page) => ({ items: page === 1 ? [1, 2] : [], total: 5 }));
    expect(r.items).toEqual([1, 2]);
  });

  it('쪽 크기는 서버가 받는 크기다', () => {
    expect(EntryListQuerySchema.parse({ limit: String(FETCH_SIZE) }).limit).toBe(FETCH_SIZE);
  });
});
