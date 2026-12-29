// ── 모듈 순서 (개인 설정) ─────────────────────────────────────────
// 저장된 순서를 목록에 적용하는 것은 서버(/core/modules/me)가 한다. 여기는 저장하기 전 화면에서 옮기는 것만.

/** from 번째를 to 번째 자리로. 범위를 벗어나거나 제자리면 그대로 */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return next;
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

/** 이 순서로 정렬. 순서에 없는 것은 원래 순서대로 맨 아래, null 이면 원래 순서 */
export function sortByOrder<T extends { name: string }>(items: readonly T[], order: readonly string[] | null): T[] {
  if (!order) return [...items];
  const at = (x: T) => {
    const i = order.indexOf(x.name);
    return i === -1 ? order.length : i;
  };
  return [...items].sort((a, b) => at(a) - at(b));
}

export function sameOrder(a: readonly { name: string }[], b: readonly { name: string }[]): boolean {
  return a.length === b.length && a.every((x, i) => x.name === b[i]?.name);
}
