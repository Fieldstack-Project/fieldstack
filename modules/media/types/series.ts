import type { InfoProblem, InfoProviderId } from './info.js';

// ── 시리즈 구성 (밖에서 받아 보여 주기만 하는 것) 공통 타입 ─────────────────────

/** 시즌(TMDB) · TV · 극장판 · OVA · ONA · 스페셜 · 모름 */
export const SERIES_TYPES = ['season', 'tv', 'movie', 'ova', 'ona', 'special', 'other'] as const;
export type SeriesType = (typeof SERIES_TYPES)[number];

/** 연결한 작품에서 본 관계. parent: 본편, summary: 총집편, alternative: 다른 버전 */
export const SERIES_RELATIONS = ['prequel', 'sequel', 'parent', 'side_story', 'spin_off', 'summary', 'alternative'] as const;
export type SeriesRelation = (typeof SERIES_RELATIONS)[number];

export interface SeriesItem {
  id: string;
  type: SeriesType;
  /** 모르면 null */
  relation: SeriesRelation | null;
  /** 연결한 작품 자신 */
  current: boolean;
  title: string;
  /** 제목과 다른 원제 */
  originalTitle: string | null;
  year: number | null;
  episodes: number | null;
  /** 받은 포스터가 있으면 바뀔 때 달라지는 값 (GET /works/:id/series/:itemId/poster) */
  posterVersion: string | null;
  /** 공급자 페이지 (같은 작품으로 묶인 만큼) */
  links: { provider: InfoProviderId; url: string }[];
  /** 내가 따로 기록한 같은 작품 (확실할 때만) */
  workId: string | null;
}

export interface WorkSeries {
  /** 받은 때 (공급자 중 가장 오래된 것), 한 번도 받지 않았으면 null */
  fetchedAt: string | null;
  items: SeriesItem[];
  /** 보이는 자료의 출처 */
  providers: InfoProviderId[];
  /** 방금 받을 때 답하지 못한 공급자 */
  problems: InfoProblem[];
}
