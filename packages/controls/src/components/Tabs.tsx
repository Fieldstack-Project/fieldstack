import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

import type { IconName } from '../icons.js';
import { stepIndex } from '../roving.js';
import { Icon } from './Icon.js';

export interface TabItem<Id extends string = string> {
  id: Id;
  label: string;
  icon?: IconName;
  /** 이름 뒤의 작은 표시 (개수 등) */
  badge?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps<Id extends string = string> {
  /** 탭 묶음의 이름 (화면 읽기 프로그램) */
  label: string;
  items: readonly TabItem<Id>[];
  value: Id;
  onChange: (id: Id) => void;
  /** 고른 탭의 내용 */
  children?: ReactNode;
  className?: string;
}

/** 탭. Tab 키로는 고른 탭에만 들어오고, ←/→·Home·End 로 옮기면 바로 그 내용이 열린다 */
export function Tabs<Id extends string>({ label, items, value, onChange, children, className = '' }: TabsProps<Id>) {
  const base = useId();
  const list = useRef<HTMLDivElement>(null);
  const current = items.findIndex((item) => item.id === value);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next =
      e.key === 'ArrowRight'
        ? stepIndex(items, current, 1)
        : e.key === 'ArrowLeft'
          ? stepIndex(items, current, -1)
          : e.key === 'Home'
            ? stepIndex(items, -1, 1)
            : e.key === 'End'
              ? stepIndex(items, -1, -1)
              : -1;
    const item = items[next];
    if (!item) return;
    e.preventDefault();
    list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    if (item.id !== value) onChange(item.id);
  };

  return (
    <div className={`fs-tabs ${className}`.trim()}>
      <div ref={list} className="fs-tabs-list" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
        {items.map((item, i) => {
          const selected = item.id === value;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`${base}-tab-${item.id}`}
              className="fs-tab"
              aria-selected={selected}
              aria-controls={selected && children !== undefined ? `${base}-panel` : undefined}
              tabIndex={selected || (current < 0 && i === 0) ? 0 : -1}
              disabled={item.disabled}
              onClick={() => onChange(item.id)}
            >
              {item.icon && <Icon name={item.icon} />}
              {item.label}
              {item.badge !== undefined && <span className="fs-tab-badge">{item.badge}</span>}
            </button>
          );
        })}
      </div>
      {children !== undefined && (
        <div
          className="fs-tabs-panel"
          role="tabpanel"
          id={`${base}-panel`}
          aria-labelledby={current >= 0 ? `${base}-tab-${value}` : undefined}
          tabIndex={0}
        >
          {children}
        </div>
      )}
    </div>
  );
}
