// ── 노션 가져오기 공통 타입 (백엔드·화면) ───────────────────────────────
//
// 원칙: 원문에 없는 날짜·회차·수량은 null(미상), 읽지 못한 글은 notes 에 원문 그대로.

import type { BookOwnership, BookType, EntryType, LinkType, OwnedType, RunStatus, WatchStatus, WorkKind } from './index.js';

/** 올릴 수 있는 ZIP 크기 */
export const IMPORT_MAX_BYTES = 100 * 1024 * 1024;

/** 어디에 적혀 있던 기록인가: 번호 목록의 표·글머리표 목록·데이터베이스 행·페이지 하나 */
export type ImportOrigin = 'record' | 'list' | 'database' | 'page';

/**
 * new 신규 · duplicate 중복 후보(제목이 같음 — 합치지 않음) ·
 * conflict 충돌(전에 가져왔는데 노션 쪽이 바뀜) · unchanged 이미 가져옴
 */
export type ImportClass = 'new' | 'duplicate' | 'conflict' | 'unchanged';

/** 읽다가 남긴 것. unresolved = 사람이 확인해야 함(미해석), info = 참고 */
export interface ImportNote {
  level: 'unresolved' | 'info';
  code: ImportNoteCode;
  /** 노션 원문 */
  text: string;
}

export const IMPORT_NOTE_CODES = [
  'status_unknown',
  'unread',
  'partial',
  'gaps',
  'version_unknown',
  'except',
  'assumed_all',
  'date_no_year',
  'bad_date',
  'bad_number',
  'date_unassigned',
  'owned_unclear',
  'bad_url',
  'memo_truncated',
  'repeat_unknown',
  'skipped_parts',
  'not_watched',
  'toc_only',
  'toc_mismatch',
  'shared_link',
  'link_guess',
  'owned_mismatch',
  'count_mismatch',
] as const;
export type ImportNoteCode = (typeof IMPORT_NOTE_CODES)[number];

export interface ImportRun {
  status: RunStatus;
  startedOn: string | null;
  finishedOn: string | null;
  /** '25~30화 시청'처럼 앞을 빼고 적은 때만 */
  startEpisode: number | null;
  lastEpisode: number | null;
  memo: string | null;
}

export interface ImportEntry {
  /** 같은 기록 안에서 항목을 가리키는 이름 (다시 가져올 때 같은 항목인지 봄) */
  key: string;
  entryType: EntryType;
  seqNumber: number | null;
  label: string | null;
  title: string | null;
  totalEpisodes: number | null;
  status: WatchStatus;
  /** 원문만으로는 상태를 알 수 없어 '예정'으로 둔 항목 */
  uncertain: boolean;
  memo: string | null;
  runs: ImportRun[];
}

export interface ImportReview {
  key: string;
  body: string;
}

export interface ImportOwned {
  itemType: OwnedType;
  entryKey: string | null;
  label: string | null;
  quantity: number | null;
  owned: boolean;
  store: string | null;
  memo: string | null;
}

export interface ImportLink {
  linkType: LinkType;
  label: string | null;
  version: string | null;
  url: string;
}

/** 노션에서 읽은 작품 하나 (DB 와 견주기 전) */
export interface ImportRecord {
  sourceRef: string;
  origin: ImportOrigin;
  /** 적혀 있던 자리 (예: '애니메이션 부분', '시청 예정', 데이터베이스 이름) */
  section: string;
  kind: WorkKind;
  titleKo: string | null;
  titleJa: string | null;
  titleEn: string | null;
  aliases: string[];
  tags: string[];
  /** 추천 분류 이름 (TOP Pick 등 — 없으면 만듦) */
  categories: string[];
  memo: string | null;
  entries: ImportEntry[];
  reviews: ImportReview[];
  owned: ImportOwned[];
  links: ImportLink[];
  notes: ImportNote[];
  /** 노션 원문 */
  raw: string;
}

/** 도서가 붙을 애니를 어떻게 알았는지: 그 애니의 표에 적힘 · 그 애니 안에 링크된 도서 표 · 이름이 같음(짐작) */
export type ImportBookLinkReason = 'record' | 'database' | 'title';

export interface ImportBookLink {
  /** 애니의 출처 식별자 (앱에만 있는 작품이면 null) */
  sourceRef: string | null;
  title: string;
  reason: ImportBookLinkReason;
}

/** 노션에서 읽은 도서 하나 */
export interface ImportBookRecord {
  sourceRef: string;
  origin: ImportOrigin;
  section: string;
  title: string;
  bookType: BookType | null;
  isOriginal: boolean;
  totalVolumes: number | null;
  ownership: BookOwnership;
  ownedVolumes: number | null;
  ownedPaper: number | null;
  ownedEbook: number | null;
  memo: string | null;
  link: ImportBookLink | null;
  notes: ImportNote[];
  raw: string;
}

/** 도서를 붙일 곳: 'none' 따로 기록 · 'work:<작품 ID>' 앱의 작품 · 'record:<key>' 이 미리보기의 작품 */
export type ImportBookTarget = string;

export interface ImportPreviewBook extends ImportBookRecord {
  key: string;
  classification: ImportClass;
  matches: ImportMatch[];
  /** 충돌: 앱에서 고친 도서라 그대로 두는지, 노션 내용으로 바꾸는지 */
  keepsApp: boolean;
  importedBefore: boolean;
  selected: boolean;
  /** 처음에 골라 둔 연결 */
  target: ImportBookTarget;
}

export interface ImportMatch {
  /** 앱에 있는 작품이면 ID, 같은 파일 안의 다른 기록이면 null */
  workId: string | null;
  title: string;
  section: string | null;
}

/** edited 앱에서 고친 후기 · deleted 앱에서 지움 · app_record 앱의 기록이 우선 */
export type ImportKeepReason = 'edited' | 'deleted' | 'app_record';

/** 충돌한 기록에서 무엇이 어떻게 되는지 */
export interface ImportChange {
  field: 'review' | 'entry' | 'entry_status' | 'other';
  label: string | null;
  current: string | null;
  incoming: string | null;
  /** update 바꿈 · add 넣음 · keep 앱의 것을 그대로 둠 */
  action: 'update' | 'add' | 'keep';
  /** keep 인 까닭 */
  reason: ImportKeepReason | null;
}

export interface ImportPreviewItem extends ImportRecord {
  key: string;
  classification: ImportClass;
  matches: ImportMatch[];
  changes: ImportChange[];
  /** 전에 가져왔다가 앱에서 지운 작품 */
  importedBefore: boolean;
  /** 처음부터 골라 둘지 (신규만) */
  selected: boolean;
}

export const IMPORT_SKIP_REASONS = [
  'excluded',
  'unknown_database',
  'empty_database',
  'empty_rows',
  'page',
  'section',
  'attachments',
] as const;
export type ImportSkipReason = (typeof IMPORT_SKIP_REASONS)[number];

/** 미디어 기록으로 가져올 수 없는 것 (빠뜨리지 않고 보여 줌) */
export interface ImportUnsupported {
  reason: ImportSkipReason;
  title: string;
  section: string | null;
  count: number;
  raw: string | null;
}

export interface ImportCounts {
  total: number;
  new: number;
  duplicate: number;
  conflict: number;
  unchanged: number;
  /** 확인이 필요한 곳(미해석)이 하나라도 있는 기록 수 */
  unresolved: number;
  /** 확인이 필요한 곳의 수 */
  unresolvedNotes: number;
  unsupported: number;
}

export interface ImportBookCounts {
  total: number;
  new: number;
  duplicate: number;
  conflict: number;
  unchanged: number;
  unresolved: number;
}

export interface ImportPreview {
  importId: string;
  fileName: string;
  expiresAt: string;
  counts: ImportCounts;
  items: ImportPreviewItem[];
  bookCounts: ImportBookCounts;
  books: ImportPreviewBook[];
  unsupported: ImportUnsupported[];
}

export type ImportItemResult = 'created' | 'updated' | 'kept' | 'skipped';

export interface ImportApplyResult {
  historyId: string | null;
  created: number;
  updated: number;
  kept: number;
  skipped: number;
  /** 고친 후기라서 덮어쓰지 않은 수 */
  reviewsKept: number;
  /** 도서 (작품과 따로 셈). waiting = 붙일 애니를 아직 가져오지 않아 따로 둔 것 */
  books: { created: number; updated: number; kept: number; skipped: number; waiting: number };
  items: { key: string; title: string; result: ImportItemResult; workId: string | null }[];
}

export interface ImportHistory {
  id: string;
  source: string;
  fileName: string | null;
  created: number;
  updated: number;
  kept: number;
  skipped: number;
  createdAt: string;
}

export interface ImportHistoryItem {
  sourceRef: string;
  title: string;
  result: ImportItemResult;
  /** 작품이면 그 작품, 도서면 붙어 있는 작품 */
  workId: string | null;
  isBook: boolean;
  /** 앱에서 지웠는지 */
  deleted: boolean;
  /** 가져올 때의 노션 원문 */
  raw: string | null;
}
