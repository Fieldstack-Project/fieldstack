import { useLayoutEffect, useRef, type RefObject } from 'react';

import { trapTab } from './focus-trap.js';
import { closeModalLayer, isTopModalLayer, openModalLayer } from './modal-stack.js';

// 창(Modal·Drawer)이 함께 쓰는 초점 규칙.
// 열면 초점이 창 안으로 들어가 머물고, Esc 는 맨 위 창만 닫고, 닫으면 열기 전 자리로 돌아간다.

/** 창 → 그 창을 열기 전에 초점이 있던 곳 */
const openers = new WeakMap<Element, Element>();
/** 열려 있는 창 (나중에 연 것이 뒤) */
const openPanels: HTMLElement[] = [];

/** 돌아갈 자리. 그 자리가 이미 사라진 창 안이면 그 창을 연 곳까지 거슬러 간다 (창이 다른 창으로 바뀐 경우) */
export function returnTarget(from: Element | null): Element | null {
  let target: Element | null | undefined = from;
  while (target && !target.isConnected) {
    const dialog: Element | null = target.closest('[role="dialog"]');
    target = dialog ? openers.get(dialog) : null;
  }
  return target ?? null;
}

/** 돌려받은 ref 를 role="dialog" 인 요소(tabIndex -1)에 단다. onEscape 가 없으면 Esc 로 닫히지 않는다 */
export function useDialog(open: boolean, onEscape: (() => void) | undefined): RefObject<HTMLDivElement | null> {
  const panel = useRef<HTMLDivElement>(null);
  // onEscape 가 렌더마다 새 함수여도 창 순서가 바뀌지 않게 ref 로 둔다
  const escape = useRef(onEscape);
  escape.current = onEscape;
  // 안쪽의 autoFocus 가 초점을 가져가기 전(그리는 동안)에 적어 둔다
  const opener = useRef<Element | null>(null);
  if (!open) opener.current = null;
  else if (!opener.current && typeof document !== 'undefined') opener.current = document.activeElement;

  // useEffect 면 창이 다른 창으로 바뀔 때 앞 창의 정리가 늦게 돌아 새 창의 autoFocus 를 빼앗는다
  useLayoutEffect(() => {
    const root = panel.current;
    if (!open || !root) return;
    const before = opener.current;
    if (before) openers.set(root, before);
    const layer = openModalLayer();
    openPanels.push(root);
    // 안쪽의 autoFocus 가 잡은 초점은 그대로 둔다
    if (!root.contains(document.activeElement)) root.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (!isTopModalLayer(layer)) return;
      if (e.key === 'Escape') escape.current?.();
      else if (e.key === 'Tab') trapTab(e, root);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      closeModalLayer(layer);
      openPanels.splice(openPanels.lastIndexOf(root), 1);
      const back = returnTarget(before);
      if (back instanceof HTMLElement) back.focus({ preventScroll: true });
      // 열었던 단추가 사라졌거나 처리 중이라 꺼져 있으면, 아래에 남은 창으로
      const below = openPanels[openPanels.length - 1];
      if (below && !below.contains(document.activeElement)) below.focus({ preventScroll: true });
    };
  }, [open]);

  return panel;
}
