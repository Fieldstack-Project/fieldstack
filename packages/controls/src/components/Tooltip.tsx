import { cloneElement, useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react';

import { floatOver, type FloatingSide } from '../floating.js';

const SHOW_DELAY_MS = 400;
const HIDE_DELAY_MS = 120; // 도움말 위로 마우스를 옮길 틈

export interface TooltipProps {
  text: string;
  side?: FloatingSide;
  /** 초점을 받을 수 있는 것 하나 (단추·링크) */
  children: ReactElement<{ 'aria-describedby'?: string }>;
}

/**
 * 짧은 도움말. 마우스를 올리거나 키보드로 들어오면 보이고, Esc 로 숨긴다.
 * 이름을 대신하지 않는다 — 아이콘만 있는 단추에는 aria-label 을 따로 준다. 터치에는 보이지 않으니 꼭 필요한 말은 넣지 않는다.
 */
export function Tooltip({ text, side = 'top', children }: TooltipProps) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState(false);

  const later = (next: boolean, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(next), ms);
  };
  const now = (next: boolean) => {
    clearTimeout(timer.current);
    setOpen(next);
  };

  useEffect(() => () => clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    const target = anchor.current?.firstElementChild;
    if (!open || !tip.current || !(target instanceof HTMLElement)) return;
    return floatOver(target, tip.current, { side, align: 'center', gap: 6 });
  }, [open, side, text]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  const described = [children.props['aria-describedby'], id].filter(Boolean).join(' ');
  return (
    <span
      ref={anchor}
      className="fs-tooltip-anchor"
      onPointerEnter={(e) => e.pointerType !== 'touch' && later(true, SHOW_DELAY_MS)}
      onPointerLeave={() => later(false, HIDE_DELAY_MS)}
      onPointerDown={() => now(false)}
      onFocus={(e) => e.target.matches(':focus-visible') && now(true)}
      onBlur={() => now(false)}
    >
      {cloneElement(children, { 'aria-describedby': described })}
      <span ref={tip} id={id} className="fs-tooltip" role="tooltip" popover="manual">
        {text}
      </span>
    </span>
  );
}
