import type { EntryType, LedgerCategory } from "../types/index";

/** 이 유형(수입·지출)에서 고를 수 있는 카테고리 */
export function categoriesFor<C extends Pick<LedgerCategory, "type">>(categories: C[], type: EntryType): C[] {
  return categories.filter((c) => c.type === type || c.type === "both");
}

/** 수입↔지출을 바꾼 뒤에도 남겨 둘 카테고리 — 새 유형의 목록에 없으면 비운다 (안 보이는 채로 저장되지 않게) */
export function categoryAfterTypeChange(categories: Pick<LedgerCategory, "id" | "type">[], type: EntryType, categoryId: string): string {
  return categoriesFor(categories, type).some((c) => c.id === categoryId) ? categoryId : "";
}

/**
 * 비워도 되는 칸 → 요청 본문. 수정할 때 비운 칸은 null 로 보내야 지워진다 (빼면 서버가 그대로 둔다).
 * 새로 만들 때는 뺀다.
 */
export function optionalFields(form: { categoryId: string; paymentMethodId: string; notes: string }, editing: boolean) {
  const empty = editing ? null : undefined;
  return {
    categoryId: form.categoryId || empty,
    paymentMethodId: form.paymentMethodId || empty,
    notes: form.notes.trim() || empty,
  };
}
