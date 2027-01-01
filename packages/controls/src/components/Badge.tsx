import type { ReactNode } from 'react';

import type { IconName } from '../icons.js';
import { Icon } from './Icon.js';

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'err' | 'info';

export interface BadgeProps {
  tone?: BadgeTone;
  icon?: IconName;
  children: ReactNode;
  className?: string;
}

/** 상태·종류를 알리는 작은 표시. 색만으로 뜻을 전하지 않도록 늘 글자를 넣는다 */
export function Badge({ tone = 'neutral', icon, children, className = '' }: BadgeProps) {
  return (
    <span className={`fs-badge fs-badge-${tone} ${className}`.trim()}>
      {icon && <Icon name={icon} size="sm" />}
      {children}
    </span>
  );
}
