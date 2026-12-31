// ── 작품 정보 찾기 (밖의 공급자에서 받은 정보) 공통 타입 ─────────────────────

import type { SeriesType } from './series.js';

export const INFO_PROVIDERS = ['tmdb', 'mal', 'wikidata'] as const;
export type InfoProviderId = (typeof INFO_PROVIDERS)[number];

export const INFO_KINDS = ['tv', 'movie'] as const;
export type InfoKind = (typeof INFO_KINDS)[number];

export const INFO_LANGS = ['ko', 'en'] as const;
export type InfoLang = (typeof INFO_LANGS)[number];

/** 찾은 후보 하나 */
export interface InfoCandidate {
  provider: InfoProviderId;
  kind: InfoKind;
  /** TV·극장판·OVA… (kind 보다 자세히). 공급자가 알려 주지 않으면 null */
  format: SeriesType | null;
  externalId: string;
  title: string;
  /** 다른 곳(TMDB·Wikidata)에서 보탠 한국어 제목 (MyAnimeList 후보) */
  titleLocal: string | null;
  /** 보탠 곳 — 출처 표시에 씀 */
  titleLocalFrom: InfoProviderId | null;
  originalTitle: string | null;
  year: number | null;
  overview: string | null;
  isAnimation: boolean;
  /** 공급자의 포스터 이름 — GET /info/thumb?provider=&poster= 로 봄 */
  poster: string | null;
  /** 모르면 null */
  seasons: number | null;
  episodes: number | null;
}

/** 답하지 못한 공급자 (나머지 결과는 그대로 씀) */
export interface InfoProblem {
  provider: InfoProviderId;
  code: string;
  error: string;
}

export interface InfoSearchResult {
  candidates: InfoCandidate[];
  problems: InfoProblem[];
}

/** 작품 더하기의 후보. workId: 이미 이 작품에 연결한 내 작품 */
export interface AddCandidate extends InfoCandidate {
  workId: string | null;
}

/**
 * 작품 더하기에서 찾은 결과.
 * held 가 있으면 밖으로 보내지 않았다 — off: TMDB·MyAnimeList 를 모두 쓸 수 없음 · alias: 검색어가 내 작품의 별칭
 */
export interface AddSearchResult {
  candidates: AddCandidate[];
  problems: InfoProblem[];
  held: 'off' | 'alias' | null;
}

/** 볼 수 있는 서비스 하나. logo: 로고 버전 (GET /info/logo/:id 로 봄), 받은 로고가 없으면 null */
export interface WatchService {
  id: number;
  name: string;
  logo: string | null;
}

/** 한 나라에서 볼 수 있는 곳 (TMDB, 자료 제공 JustWatch). flatrate: 구독 */
export interface RegionWatch {
  /** 나라 코드 (ISO 3166-1, 'KR') */
  region: string;
  /** TMDB 의 볼 수 있는 곳 페이지 */
  link: string | null;
  flatrate: WatchService[];
  rent: WatchService[];
  buy: WatchService[];
}

export interface WatchInfo {
  /** 작품 정보와 따로 한 달마다 새로 받는다 */
  fetchedAt: string;
  /** 고른 나라의 차례대로, 받은 것만 */
  regions: RegionWatch[];
  /** 골랐지만 아직 받지 않은 나라 */
  pending: string[];
}

/** 볼 수 있는 곳을 받을 나라 — 처음 값과 한도 */
export const DEFAULT_WATCH_REGIONS = ['KR', 'JP'];
export const MAX_WATCH_REGIONS = 5;

/** 작품에 연결해 받아 둔 정보 — 사용자가 적은 값과 따로 */
export interface WorkInfo {
  provider: InfoProviderId;
  kind: InfoKind;
  externalId: string;
  /** 공급자 페이지 */
  url: string;
  title: string | null;
  titleLocal: string | null;
  titleLocalFrom: InfoProviderId | null;
  originalTitle: string | null;
  overview: string | null;
  /** 'YYYY-MM-DD' · 'YYYY-MM' · 'YYYY' */
  releaseDate: string | null;
  seasons: number | null;
  episodes: number | null;
  genres: string[];
  /** TMDB 에 연결했을 때만. null 이면 아직 받지 않음 */
  watch: WatchInfo | null;
  hasPoster: boolean;
  fetchedAt: string;
  /** 보관 기간이 지났거나 공급자에서 없어져 내용을 지움 */
  expired: boolean;
}

/** 목록에 함께 보내는 짧은 정보 */
export interface WorkInfoBrief {
  provider: InfoProviderId;
  originalTitle: string | null;
  year: number | null;
  /** 구독으로 볼 수 있는 서비스 — 고른 나라 중 앞에서부터 처음으로 있는 나라의 것 */
  streaming: { region: string; /** 첫째로 고른 나라의 것인지 */ first: boolean; services: WatchService[] } | null;
}

/** ready: 쓸 수 있음 · no_key: 관리자가 키를 넣어야 함 · blocked: 멈춤·한도·키를 못 읽음 · unavailable: 이 서버에 기능이 없음 */
export type InfoState = 'ready' | 'no_key' | 'blocked' | 'unavailable';
export type InfoStates = Record<InfoProviderId, InfoState>;

/** 한꺼번에 찾기의 작품 하나 결과. certain: 제목이 똑같은 애니가 하나뿐 */
export interface InfoSuggestion {
  workId: string;
  result: 'certain' | 'ambiguous' | 'none' | 'linked';
  candidate: InfoCandidate | null;
}
