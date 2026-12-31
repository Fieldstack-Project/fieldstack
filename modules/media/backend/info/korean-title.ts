import { normalizeSearch } from '../search.js';

// ── MyAnimeList 작품의 한국어 제목 고르기 (순수 함수) ─────────────────────────
//
// MyAnimeList 에는 한국어 제목이 없어 Wikidata 에서 번호로 찾는다 — 확실할 때만 쓰고 아니면 받은 제목 그대로 둔다.
// TMDB 는 거치지 않는다 (셋을 함께 켜 쓰는 일이 적음, 오너 2027-01-01). 요청은 service.ts, Wikidata 읽기는 wikidata.ts.

export const hasHangul = (s: string | null): s is string => s !== null && /[가-힣]/.test(s);

const same = (a: string | null, b: string | null): boolean => a !== null && b !== null && normalizeSearch(a) !== '' && normalizeSearch(a) === normalizeSearch(b);

/** 한국어 제목을 찾을 MyAnimeList 작품 */
export interface MalWork {
  malId: string;
  originalTitle: string | null;
}

/** Wikidata 항목에서 쓰는 것 */
export interface LabeledItem {
  ko: string | null;
  ja: string | null;
  malIds: string[];
}

/**
 * Wikidata 항목의 한국어 이름. 번호 하나에 항목이 여럿일 수 있어 한국어 이름이 있는 것을 고른다.
 * 번호가 여러 개 적힌 항목은 다른 시즌의 이름일 수 있으므로 일본어 이름이 원제와 같을 때만.
 */
export function koreanFromWikidata(work: MalWork, items: LabeledItem[]): string | null {
  const own = items.filter((x) => x.malIds.includes(work.malId) && hasHangul(x.ko));
  return (own.find((x) => same(x.ja, work.originalTitle)) ?? own.find((x) => x.malIds.length === 1))?.ko ?? null;
}
