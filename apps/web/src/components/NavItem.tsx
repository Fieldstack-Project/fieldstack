import type { KeyboardEvent, ReactElement } from "react";

import { Icon, Tooltip, type IconName } from "@fieldstack/controls";

interface NavItemProps {
  icon: IconName;
  label: string;
  onClick: () => void;
  current?: boolean;
  /** 사이드바를 접었을 때: 아이콘만 보이고 이름은 도움말로 */
  collapsed?: boolean;
  /** 이름 뒤의 수 (안 읽은 알림) */
  badge?: { text: string; label: string };
}

/** 사이드바 메뉴 한 줄 */
export function NavItem({ icon, label, onClick, current = false, collapsed = false, badge }: NavItemProps) {
  return (
    <NavTip text={label} show={collapsed}>
      <button type="button" className="shell-nav-item" aria-current={current ? "page" : undefined} onClick={onClick}>
        <Icon name={icon} size="lg" />
        <span className="shell-nav-text">{label}</span>
        {badge && (
          <span className="shell-nav-badge" aria-label={badge.label}>
            {badge.text}
          </span>
        )}
      </button>
    </NavTip>
  );
}

/** 접힌 사이드바에서만 이름 도움말을 붙인다 */
export function NavTip({ text, show, children }: { text: string; show: boolean; children: ReactElement<{ "aria-describedby"?: string }> }) {
  return show ? <Tooltip text={text} side="right">{children}</Tooltip> : children;
}

/** 메뉴 안에서 ↑/↓ 로 옮겨 다니기 (Tab 으로도 된다) */
export function moveNavFocus(e: KeyboardEvent<HTMLElement>): void {
  if (e.defaultPrevented || e.altKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button.shell-nav-item"));
  const at = items.findIndex((b) => b === document.activeElement);
  if (at === -1) return;
  e.preventDefault();
  const step = e.key === "ArrowDown" ? 1 : -1;
  items[(at + step + items.length) % items.length]?.focus();
}
