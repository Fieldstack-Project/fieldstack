// 탭·메뉴에서 화살표 키로 옮겨 다닐 자리 (순수 함수). 끌 수 있는 항목은 건너뛰고, 끝에서는 처음으로 돈다.

export interface RovingItem {
  disabled?: boolean;
  label: string;
}

/** 지금 자리에서 dir(1 다음, -1 이전)로. from 이 -1 이면 그 방향의 첫 항목. 갈 곳이 없으면 -1 */
export function stepIndex(items: readonly RovingItem[], from: number, dir: 1 | -1): number {
  const n = items.length;
  let i = from < 0 ? (dir === 1 ? -1 : n) : from;
  for (let tries = 0; tries < n; tries++) {
    i = (i + dir + n) % n;
    if (!items[i]?.disabled) return i;
  }
  return -1;
}

/** 글자를 누르면 그 글자로 시작하는 다음 항목. 없으면 -1 */
export function typeaheadIndex(items: readonly RovingItem[], from: number, char: string): number {
  const c = char.toLocaleLowerCase();
  for (let k = 1; k <= items.length; k++) {
    const i = (from + k + items.length) % items.length;
    const item = items[i];
    if (item && !item.disabled && item.label.toLocaleLowerCase().startsWith(c)) return i;
  }
  return -1;
}
