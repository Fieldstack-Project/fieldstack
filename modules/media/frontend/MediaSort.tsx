import { Select } from "@fieldstack/controls";

import { t } from "./i18n";

// ── 목록 정렬 고르기 (작품·도서) — 순서는 서버가 매기고, 고른 것은 이 브라우저가 기억한다 ─────

export const WORK_SORT_KEY = "fs_media_sort";
export const BOOK_SORT_KEY = "fs_media_books_sort";

/** 이 브라우저에서 마지막으로 고른 정렬 (없으면 목록의 첫째) */
export function loadSort<T extends string>(key: string, sorts: readonly T[]): T {
  try {
    const saved = localStorage.getItem(key);
    return sorts.find((s) => s === saved) ?? sorts[0]!;
  } catch {
    return sorts[0]!;
  }
}

export function saveSort(key: string, sort: string): void {
  try {
    localStorage.setItem(key, sort);
  } catch {
    /* 저장하지 못해도 정렬은 바뀜 */
  }
}

export function SortSelect<T extends string>({ value, sorts, onChange, className = "" }: { value: T; sorts: readonly T[]; onChange: (sort: T) => void; className?: string }) {
  return (
    <Select
      className={`media-sort ${className}`}
      aria-label={t("sort.label")}
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      options={sorts.map((s) => ({ value: s, label: t(`sort.${s}`) }))}
    />
  );
}
