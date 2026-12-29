import { z } from 'zod';

import { BOOK_OWNERSHIPS, BOOK_SORTS, BOOK_TYPES, ENTRY_TYPES, LINK_TYPES, OWNED_TYPES, RUN_STATUSES, WATCH_STATUSES, WORK_KINDS, WORK_SORTS } from '../types/index.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** 'YYYY-MM-DD' (실제 있는 날짜), null = 미상 */
const dateOrNull = z
  .string()
  .regex(DATE, '날짜는 YYYY-MM-DD 형식이어야 합니다.')
  .refine((s) => {
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
  }, '없는 날짜입니다.')
  .nullable();

/** 빈 글자는 null 로 */
const text = (max: number) =>
  z
    .string()
    .max(max)
    .transform((s) => (s.trim() === '' ? null : s.trim()))
    .nullable();

/** 긴 글 (후기 본문) — 앞뒤 공백은 그대로 둠, 빈 글은 null */
const longText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((s) => (s.trim() === '' ? null : s))
    .nullable();

const intOrNull = (max: number) => z.number().int().min(0).max(max).nullable();

/** 시작 화수 — 1화부터는 비운 것과 같다 */
const startEpisode = intOrNull(100000).transform((n) => (n !== null && n > 1 ? n : null));

const stringList = (maxItems: number, maxLen: number) =>
  z
    .array(z.string().max(maxLen))
    .max(maxItems)
    .transform((list) => [...new Set(list.map((s) => s.trim()).filter((s) => s !== ''))]);

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, '잘못된 ID');

/** 링크 — http(s)만 (javascript: 같은 주소는 거절) */
const httpUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }, '주소는 http:// 또는 https:// 로 시작해야 합니다.');

const workFields = {
  kind: z.enum(WORK_KINDS),
  titleKo: text(300).optional(),
  titleJa: text(300).optional(),
  titleEn: text(300).optional(),
  aliases: stringList(30, 200).optional(),
  tags: stringList(30, 40).optional(),
  memo: longText(5000).optional(),
  categoryIds: z.array(uuid).max(20).optional(),
};

const entryFields = {
  entryType: z.enum(ENTRY_TYPES),
  seqNumber: intOrNull(9999).optional(),
  label: text(100).optional(),
  title: text(300).optional(),
  totalEpisodes: intOrNull(100000).optional(),
  status: z.enum(WATCH_STATUSES).optional(),
  sortOrder: z.number().int().min(-100000).max(100000).optional(),
  memo: longText(5000).optional(),
};

export const createEntrySchema = z.object(entryFields);
/** 수정에서는 상태를 받지 않는다 — 상태는 /status·/next·/rewatch 로만 (회차 기록과 어긋나지 않게) */
export const updateEntrySchema = z.object(entryFields).omit({ status: true }).partial();

/** seriesItemId: 시리즈 구성의 카드에서 만들면 바로 그 카드와 잇는다 */
export const addEntrySchema = z.object({ ...entryFields, seriesItemId: uuid.optional() });

export const createWorkSchema = z
  .object({
    ...workFields,
    /** 처음 항목 (없으면: 영화는 '영화' 하나, 시리즈는 '1기' 하나) */
    entries: z.array(createEntrySchema).max(50).optional(),
    /** 작품 전체에 대한 첫 후기 */
    review: longText(50000).optional(),
  })
  .refine((w) => Boolean(w.titleKo || w.titleJa || w.titleEn), { message: '제목을 하나 이상 적어 주세요.' });

export const updateWorkSchema = z.object(workFields).partial();

export const listQuerySchema = z.object({
  q: z.string().max(200).optional(),
  status: z.enum(WATCH_STATUSES).optional(),
  kind: z.enum(WORK_KINDS).optional(),
  category: uuid.optional(),
  tag: z.string().max(40).optional(),
  sort: z.enum(WORK_SORTS).default('updated'),
});

export const setStatusSchema = z.object({
  status: z.enum(WATCH_STATUSES),
  /** 시작·완료 날짜 (안 주면 오늘, null 이면 미상) */
  date: dateOrNull.optional(),
  /** 새 회차를 시작하며 정하는 시작 화수 (시청 중으로 바꿀 때만) */
  startEpisode: startEpisode.optional(),
});

export const nextEpisodeSchema = z.object({
  /** 기록할 날짜 (안 주면 오늘) */
  date: dateOrNull.optional(),
});

export const runFields = {
  status: z.enum(RUN_STATUSES),
  startedOn: dateOrNull.optional(),
  finishedOn: dateOrNull.optional(),
  startEpisode: startEpisode.optional(),
  lastEpisode: intOrNull(100000).optional(),
  memo: longText(2000).optional(),
};
export const createRunSchema = z.object(runFields);
export const updateRunSchema = z.object(runFields).partial();

export const reviewSchema = z.object({
  entryId: uuid.nullable().optional(),
  body: longText(50000).optional(),
  memo: longText(5000).optional(),
});

const ownedFields = {
  entryId: uuid.nullable().optional(),
  itemType: z.enum(OWNED_TYPES),
  label: text(200).optional(),
  quantity: intOrNull(100000).optional(),
  owned: z.boolean().optional(),
  store: text(100).optional(),
  memo: longText(2000).optional(),
};
export const createOwnedSchema = z.object(ownedFields);
export const updateOwnedSchema = z.object(ownedFields).partial();

const bookFields = {
  /** 붙일 작품 (null = 애니 없이 따로) */
  workId: uuid.nullable().optional(),
  title: z.string().trim().min(1, '제목을 적어 주세요.').max(300),
  bookType: z.enum(BOOK_TYPES).nullable().optional(),
  isOriginal: z.boolean().optional(),
  totalVolumes: intOrNull(100000).optional(),
  ownership: z.enum(BOOK_OWNERSHIPS).optional(),
  ownedVolumes: intOrNull(100000).optional(),
  ownedPaper: intOrNull(100000).optional(),
  ownedEbook: intOrNull(100000).optional(),
  originalTitle: text(300).optional(),
  author: text(300).optional(),
  artist: text(300).optional(),
  originId: z
    .string()
    .regex(/^Q[1-9]\d{0,11}$/)
    .nullable()
    .optional(),
  memo: longText(5000).optional(),
};
export const createBookSchema = z.object(bookFields);
export const updateBookSchema = z.object(bookFields).partial();
export const listBooksQuerySchema = z.object({ q: z.string().max(200).optional(), sort: z.enum(BOOK_SORTS).default('title') });

const linkFields = {
  entryId: uuid.nullable().optional(),
  linkType: z.enum(LINK_TYPES),
  label: text(100).optional(),
  version: text(100).optional(),
  url: httpUrl,
  sortOrder: z.number().int().min(-100000).max(100000).optional(),
};
export const createLinkSchema = z.object(linkFields);
export const updateLinkSchema = z.object(linkFields).partial();

export const categorySchema = z.object({
  name: z.string().trim().min(1, '이름을 적어 주세요.').max(40),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, '색은 #RRGGBB 형식')
    .nullable()
    .optional(),
  sortOrder: z.number().int().min(-100000).max(100000).optional(),
});
export const updateCategorySchema = categorySchema.partial();

export const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
