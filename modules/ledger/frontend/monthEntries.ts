/** 서버가 한 번에 주는 가장 큰 쪽 크기 (backend/validation.ts 의 EntryListQuerySchema) */
export const FETCH_SIZE = 100;

/**
 * 한 달 거래를 끝까지 받는다. 쪽 나누기·정렬은 표(DataTable)가 받은 것 전체로 하므로,
 * 첫 쪽만 받으면 나머지 거래는 볼 방법이 없다.
 */
export async function fetchAll<T>(fetchPage: (page: number) => Promise<{ items: T[]; total: number }>): Promise<{ items: T[]; total: number }> {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const res = await fetchPage(page);
    items.push(...res.items);
    if (res.items.length === 0 || items.length >= res.total) return { items, total: res.total };
  }
}

export interface YearMonth {
  year: number;
  month: number;
}

/** 다음 달로 넘길 수 있는지: 이번 달까지는 늘, 그 뒤로는 앞날 거래(`latestDate`)가 있는 달까지 */
export function canGoNext(shown: YearMonth, now: YearMonth, latestDate: string | null): boolean {
  const at = shown.year * 12 + shown.month;
  if (at < now.year * 12 + now.month) return true;
  return latestDate !== null && at < Number(latestDate.slice(0, 4)) * 12 + Number(latestDate.slice(5, 7));
}
