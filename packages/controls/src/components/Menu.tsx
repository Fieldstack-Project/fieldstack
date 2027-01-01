import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { floatOver, type FloatingAlign } from '../floating.js';
import type { IconName } from '../icons.js';
import { controlLabels } from '../labels.js';
import { closeModalLayer, isTopModalLayer, openModalLayer } from '../modal-stack.js';
import { stepIndex, typeaheadIndex } from '../roving.js';
import { Button, type ButtonSize, type ButtonVariant } from './Button.js';
import { Icon } from './Icon.js';

export interface MenuItem {
  id: string;
  label: string;
  icon?: IconName;
  /** 지우기처럼 되돌리기 어려운 것 */
  danger?: boolean;
  disabled?: boolean;
  /** 이 항목 위에 줄을 긋는다 */
  separated?: boolean;
  onSelect: () => void;
}

export interface MenuProps {
  /** 단추의 이름. trigger 에 글자가 없을 때 꼭 필요하다 (기본 "더 보기") */
  label?: string;
  items: readonly MenuItem[];
  /** 단추 안에 넣을 것 (기본: 점 세 개) */
  trigger?: ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 메뉴를 단추의 어느 쪽 끝에 맞출지 */
  align?: Extract<FloatingAlign, 'start' | 'end'>;
  disabled?: boolean;
  className?: string;
}

/** 단추를 누르면 열리는 메뉴. ↑/↓·Home·End·첫 글자로 옮기고, Esc·바깥 누르기·Tab 으로 닫는다 */
export function Menu({
  label,
  items,
  trigger,
  variant = 'ghost',
  size = 'sm',
  align = 'end',
  disabled = false,
  className = '',
}: MenuProps) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // 열 때 초점을 둘 항목 (닫혀 있으면 null)
  const [start, setStart] = useState<'first' | 'last' | null>(null);
  const open = start !== null;

  const triggerButton = () => root.current?.querySelector<HTMLButtonElement>('.fs-menu-trigger') ?? null;
  const itemButtons = () => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);

  useLayoutEffect(() => {
    const anchor = triggerButton();
    if (start === null || !anchor || !menu.current) return;
    const stop = floatOver(anchor, menu.current, { side: 'bottom', align });
    itemButtons()[stepIndex(items, -1, start === 'first' ? 1 : -1)]?.focus();
    return stop;
    // 열리는 순간에만 초점을 옮긴다 (items 가 새 배열이어도 다시 옮기지 않게)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start, align]);

  useEffect(() => {
    if (!open) return;
    // 창 안에서 열었을 때 Esc 는 메뉴만 닫는다 (modal-stack)
    const layer = openModalLayer();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || !isTopModalLayer(layer)) return;
      setStart(null);
      triggerButton()?.focus();
    };
    const onPress = (e: PointerEvent) => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) setStart(null);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPress, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPress, true);
      closeModalLayer(layer);
    };
  }, [open]);

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Tab') {
      // 단추로 돌아간 자리에서 다음(이전) 칸으로 넘어간다
      triggerButton()?.focus();
      setStart(null);
      return;
    }
    const buttons = itemButtons();
    const at = buttons.findIndex((b) => b === document.activeElement);
    const typed = e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey;
    const next =
      e.key === 'ArrowDown'
        ? stepIndex(items, at, 1)
        : e.key === 'ArrowUp'
          ? stepIndex(items, at, -1)
          : e.key === 'Home'
            ? stepIndex(items, -1, 1)
            : e.key === 'End'
              ? stepIndex(items, -1, -1)
              : typed
                ? typeaheadIndex(items, at, e.key)
                : -1;
    if (next < 0) return;
    e.preventDefault();
    buttons[next]?.focus();
  };

  return (
    <span ref={root} className={`fs-menu-root ${className}`.trim()}>
      <Button
        type="button"
        variant={variant}
        size={size}
        className={`fs-menu-trigger ${trigger === undefined ? 'fs-menu-trigger-icon' : ''}`.trim()}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label ?? (trigger === undefined ? controlLabels().more : undefined)}
        disabled={disabled}
        onClick={() => setStart(open ? null : 'first')}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          e.preventDefault();
          setStart(e.key === 'ArrowDown' ? 'first' : 'last');
        }}
      >
        {trigger ?? <Icon name="ellipsis" />}
      </Button>
      {open && (
        <div
          ref={menu}
          id={id}
          className="fs-menu"
          role="menu"
          aria-label={label ?? controlLabels().more}
          popover="manual"
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className={`fs-menu-item ${item.danger ? 'fs-menu-item-danger' : ''} ${item.separated ? 'fs-menu-item-separated' : ''}`.trim()}
              tabIndex={-1}
              disabled={item.disabled}
              onClick={() => {
                setStart(null);
                triggerButton()?.focus();
                item.onSelect();
              }}
            >
              {item.icon && <Icon name={item.icon} />}
              {item.label}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
