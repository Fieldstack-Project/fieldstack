// 메뉴·도움말처럼 단추 옆에 떠 있는 것의 자리 (순수 함수 — 시험은 floating.test.ts).
// 원하는 쪽에 자리가 없으면 반대쪽으로 뒤집고, 화면 밖으로 나가지 않게 당긴다.

export type FloatingSide = 'top' | 'bottom';
export type FloatingAlign = 'start' | 'center' | 'end';

export interface FloatingRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FloatingOptions {
  side: FloatingSide;
  align: FloatingAlign;
  /** 단추와의 사이 */
  gap?: number;
  /** 화면 가장자리에서 띄울 거리 */
  margin?: number;
}

export function placeFloating(
  anchor: FloatingRect,
  box: { width: number; height: number },
  viewport: { width: number; height: number },
  { side, align, gap = 4, margin = 8 }: FloatingOptions,
): { left: number; top: number; side: FloatingSide } {
  const above = anchor.top - gap - box.height;
  const below = anchor.top + anchor.height + gap;
  const fitsAbove = above >= margin;
  const fitsBelow = below + box.height <= viewport.height - margin;
  const placed: FloatingSide =
    side === 'bottom' ? (fitsBelow || !fitsAbove ? 'bottom' : 'top') : fitsAbove || !fitsBelow ? 'top' : 'bottom';

  const wanted =
    align === 'start'
      ? anchor.left
      : align === 'end'
        ? anchor.left + anchor.width - box.width
        : anchor.left + (anchor.width - box.width) / 2;

  const clamp = (v: number, size: number, max: number) => Math.max(margin, Math.min(v, max - margin - size));
  return {
    left: clamp(wanted, box.width, viewport.width),
    top: clamp(placed === 'bottom' ? below : above, box.height, viewport.height),
    side: placed,
  };
}

/**
 * 떠 있는 요소를 화면 맨 위 층(Popover)에 띄우고 자리를 맞춘다. 돌려받은 함수는 정리.
 * 맨 위 층이라 카드의 overflow 나 창(Modal)의 z-index 에 가려지지 않는다.
 */
export function floatOver(anchor: HTMLElement, box: HTMLElement, options: FloatingOptions): () => void {
  const place = () => {
    const a = anchor.getBoundingClientRect();
    const { left, top } = placeFloating(
      a,
      { width: box.offsetWidth, height: box.offsetHeight },
      { width: document.documentElement.clientWidth, height: window.innerHeight },
      options,
    );
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  };
  if (!box.matches(':popover-open')) box.showPopover();
  place();
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
  return () => {
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    if (box.isConnected && box.matches(':popover-open')) box.hidePopover();
  };
}
