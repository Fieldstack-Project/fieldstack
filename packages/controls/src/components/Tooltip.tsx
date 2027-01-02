import { cloneElement, useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react';

import { floatOver, type FloatingSide } from '../floating.js';

const SHOW_DELAY_MS = 400;
const SHOW_DELAY_PRESS_MS = 120; // 도움말을 보려고 일부러 댄 것이라 빨리
const HIDE_DELAY_MS = 120; // 도움말 위로 마우스를 옮길 틈

export interface TooltipProps {
  text: string;
  side?: FloatingSide;
  /**
   * 눌러도 보인다: 한 번 누르면 바깥을 누르거나 다시 누를 때까지 남는다.
   * 누르는 것 자체가 "설명 보기"인 단추(InfoTip)에만 쓴다 — 다른 일을 하는 단추는 누르면 도움말이 사라져야 한다.
   */
  press?: boolean;
  /** 초점을 받을 수 있는 것 하나 (단추·링크) */
  children: ReactElement<{ 'aria-describedby'?: string }>;
}

/**
 * 짧은 도움말. 마우스를 올리거나 키보드로 들어오면 보이고, Esc 로 숨긴다.
 * 이름을 대신하지 않는다 — 아이콘만 있는 단추에는 aria-label 을 따로 준다.
 * 터치에는 보이지 않으니 꼭 필요한 말은 넣지 않는다 (설명을 터치로도 보여야 하면 InfoTip).
 */
export function Tooltip({ text, side = 'top', press = false, children }: TooltipProps) {
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pinned = useRef(false);
  const [open, setOpen] = useState(false);

  const later = (next: boolean, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(next), ms);
  };
  const now = (next: boolean, pin = false) => {
    clearTimeout(timer.current);
    pinned.current = pin;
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
    const close = () => {
      pinned.current = false;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    // 단추를 눌러도 초점이 가지 않는 브라우저(Safari)에서는 blur 가 오지 않는다
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Node && anchor.current?.contains(e.target))) close();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  const described = [children.props['aria-describedby'], id].filter(Boolean).join(' ');
  return (
    <span
      ref={anchor}
      className="fs-tooltip-anchor"
      onPointerEnter={(e) => e.pointerType !== 'touch' && later(true, press ? SHOW_DELAY_PRESS_MS : SHOW_DELAY_MS)}
      onPointerLeave={() => !pinned.current && later(false, HIDE_DELAY_MS)}
      onPointerDown={() => !press && now(false)}
      onClick={(e) => {
        // 도움말 글을 눌렀을 때는 그대로 둔다
        if (!press || tip.current?.contains(e.target as Node)) return;
        now(!pinned.current, !pinned.current);
      }}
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
