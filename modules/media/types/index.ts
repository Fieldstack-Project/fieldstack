// ── 미디어 기록 모듈 공통 타입 (백엔드·화면이 함께 씀) ─────────────────
//
// 날짜는 'YYYY-MM-DD' 글자, null 이면 "미상". 화수·수량도 null = 미상.

import type { WorkInfo, WorkInfoBrief } from './info.js';

export const WORK_KINDS = ['series', 'movie'] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

/** 항목 종류: 시즌(n기)·파트(쿨)·OVA·OAD·극장판/영화·스페셜·기타 */
export const ENTRY_TYPES = ['season', 'part', 'ova', 'oad', 'movie', 'special', 'other'] as const;
export type EntryType = (typeof ENTRY_TYPES)[number];

/** 항목의 시청 상태: 예정·시청 중·완료·보류·후속작 대기 */
export const WATCH_STATUSES = ['planned', 'watching', 'completed', 'on_hold', 'waiting_sequel'] as const;
export type WatchStatus = (typeof WATCH_STATUSES)[number];

/** 시청 회차의 상태 (재시청마다 회차 하나) */
export const RUN_STATUSES = ['watching', 'completed', 'on_hold', 'stopped'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const OWNED_TYPES = ['episodes', 'paper_book', 'ebook', 'goods', 'disc', 'other'] as const;
export type OwnedType = (typeof OWNED_TYPES)[number];

export const LINK_TYPES = ['ott', 'original', 'wiki', 'official', 'other'] as const;
export type LinkType = (typeof LINK_TYPES)[number];

/** 도서 종류 (null = 종류 미상) */
export const BOOK_TYPES = ['manga', 'light_novel', 'novel', 'webtoon', 'other'] as const;
export type BookType = (typeof BOOK_TYPES)[number];

/** 도서 보유: 보유·구매 예정·없음 */
export const BOOK_OWNERSHIPS = ['owned', 'planned', 'none'] as const;
export type BookOwnership = (typeof BOOK_OWNERSHIPS)[number];

export interface MediaCategory {
  id: string;
  name: string;
  color: string | null;
  sortOrder: number;
}

export interface WatchRun {
  id: string;
  entryId: string;
  runNumber: number;
  status: RunStatus;
  startedOn: string | null;
  finishedOn: string | null;
  /** 시작 화수 — 앞부분을 건너뛰고 이 화부터 봄. null 이면 1화부터 */
  startEpisode: number | null;
  lastEpisode: number | null;
  memo: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MediaEntry {
  id: string;
  workId: string;
  entryType: EntryType;
  seqNumber: number | null;
  label: string | null;
  title: string | null;
  totalEpisodes: number | null;
  status: WatchStatus;
  sortOrder: number;
  memo: string | null;
  sourceRef: string | null;
  /** 첫 시청부터 지금까지 (회차 번호 순) */
  runs: WatchRun[];
  /** 끝낸 회차 수 (재시청 포함) */
  completedCount: number;
  /** 시리즈 구성에서 이 항목과 짝인 작품. episodes: 그 작품의 전체 회차(모르거나 항목 여럿이 나눠 가지면 null). 짝이 없으면 null */
  series: { episodes: number | null; byUser: boolean } | null;
  /** 되돌릴 수 있는 마지막 빠른 기록 (없으면 null) */
  lastAction: ProgressAction | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProgressAction {
  id: string;
  action: 'next_episode' | 'set_status' | 'rewatch';
  /** 사람이 읽는 설명 (예: '3화 기록', '완료로 바꿈') */
  summary: string;
  createdAt: string;
}

export interface MediaReview {
  id: string;
  workId: string;
  entryId: string | null;
  body: string | null;
  memo: string | null;
  sourceRef: string | null;
  userEditedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OwnedItem {
  id: string;
  workId: string;
  entryId: string | null;
  itemType: OwnedType;
  label: string | null;
  quantity: number | null;
  owned: boolean;
  store: string | null;
  memo: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 원작·관련 도서. workId 가 null 이면 애니 없이 따로 적은 도서 */
export interface MediaBook {
  id: string;
  workId: string | null;
  title: string;
  bookType: BookType | null;
  /** 원작이면 true, 스핀오프·앤솔로지·팬북 같은 관련 도서면 false */
  isOriginal: boolean;
  totalVolumes: number | null;
  ownership: BookOwnership;
  /** 가진 권수 (종이·전자 어느 쪽이든). ownership 이 owned 인데 null 이면 권수 미상 */
  ownedVolumes: number | null;
  ownedPaper: number | null;
  ownedEbook: number | null;
  /** 원제 */
  originalTitle: string | null;
  /** 글 작가 */
  author: string | null;
  /** 그림 작가 (글과 같으면 비움) */
  artist: string | null;
  /** 원제·작가를 채울 때 고른 Wikidata 항목 ('Q123') */
  originId: string | null;
  memo: string | null;
  /** 올린 표지가 바뀌면 달라지는 값 (GET /books/:id/cover 로 봄), 표지가 없으면 null */
  coverVersion: string | null;
  sourceRef: string | null;
  userEditedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 애니의 원작 후보 (Wikidata) */
export interface BookOriginCandidate {
  originId: string;
  /** 한국어 제목 (없으면 null) */
  titleKo: string | null;
  originalTitle: string | null;
  bookType: BookType | null;
  authors: string[];
  artists: string[];
  year: number | null;
}

/** 작품 목록의 정렬. updated: 최근에 기록하거나 고친 것부터 */
export const WORK_SORTS = ['updated', 'title', 'title_desc', 'added', 'added_old', 'year', 'year_old'] as const;
export type WorkSort = (typeof WORK_SORTS)[number];
export const BOOK_SORTS = ['title', 'title_desc', 'added', 'added_old', 'updated'] as const;
export type BookSort = (typeof BOOK_SORTS)[number];

export interface MediaLink {
  id: string;
  workId: string;
  entryId: string | null;
  linkType: LinkType;
  label: string | null;
  version: string | null;
  url: string;
  sortOrder: number;
}

export interface MediaWork {
  id: string;
  kind: WorkKind;
  titleKo: string | null;
  titleJa: string | null;
  titleEn: string | null;
  aliases: string[];
  tags: string[];
  memo: string | null;
  /** 올린 포스터든 받은 포스터든 */
  hasPoster: boolean;
  /** own: 사용자가 올림 · info: 연결한 정보에서 받음 */
  posterSource: 'own' | 'info' | null;
  /** 포스터가 바뀌면 달라지는 값 (화면이 다시 받을 때를 앎) */
  posterVersion: string | null;
  sourceRef: string | null;
  categoryIds: string[];
  createdAt: string;
  updatedAt: string;
}

/** 목록 한 줄: 작품 + 항목(회차 포함) + 개수 */
export interface MediaWorkSummary extends MediaWork {
  entries: MediaEntry[];
  /** 밖에서 찾아 연결한 정보 (없으면 null) */
  infoBrief: WorkInfoBrief | null;
  reviewCount: number;
  ownedCount: number;
  /** 원작이 먼저, 그다음 관련 도서 */
  books: MediaBook[];
}

/** 상세: 작품 + 항목 + 후기 + 소장 + 링크 */
export interface MediaWorkDetail extends MediaWorkSummary {
  info: WorkInfo | null;
  reviews: MediaReview[];
  owned: OwnedItem[];
  links: MediaLink[];
}

/** 빠른 기록(다음 화·상태·재시청·되돌리기)의 결과 */
export interface ProgressResult {
  entry: MediaEntry;
  /** 사람이 읽는 결과 (예: '3화까지 봤습니다', '마지막 화 — 완료로 바꿨습니다') */
  message: string;
}
