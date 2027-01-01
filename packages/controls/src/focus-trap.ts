// 창이 열려 있는 동안 Tab 이 창 밖으로 나가지 않게 한다.

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.tabIndex >= 0 && el.getClientRects().length > 0,
  );
}

/** Tab 을 누른 순간 부른다. 끝에서 처음으로(Shift+Tab 은 반대로) 돌린다 */
export function trapTab(e: KeyboardEvent, root: HTMLElement): void {
  const list = focusableIn(root);
  const first = list[0];
  const last = list[list.length - 1];
  if (!first || !last) {
    e.preventDefault();
    root.focus();
    return;
  }
  const active = document.activeElement;
  const outside = !(active instanceof Node) || !root.contains(active);
  if (e.shiftKey ? outside || active === first || active === root : outside || active === last) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  }
}
