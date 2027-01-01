import type { ReactNode } from 'react';

import type { IconName } from '../icons.js';
import { controlLabels } from '../labels.js';
import { Icon } from './Icon.js';

export type AlertVariant = 'success' | 'warning' | 'error' | 'info';

export interface AlertProps {
  variant: AlertVariant;
  title?: string;
  children: ReactNode;
  onClose?: () => void;
  className?: string;
}

const ICONS: Record<AlertVariant, IconName> = {
  success: 'circle-check',
  warning: 'triangle-alert',
  error:   'circle-x',
  info:    'info',
};

export function Alert({
  variant,
  title,
  children,
  onClose,
  className = '',
}: AlertProps) {
  return (
    <div
      className={`fs-alert fs-alert-${variant} ${className}`}
      role={variant === 'error' ? 'alert' : 'status'}
    >
      <Icon name={ICONS[variant]} className="fs-alert-icon" />
      <div className="fs-alert-body">
        {title && <p className="fs-alert-title">{title}</p>}
        <p className="fs-alert-msg">{children}</p>
      </div>
      {onClose && (
        <button
          type="button"
          className="fs-alert-close"
          onClick={onClose}
          aria-label={controlLabels().close}
        >
          <Icon name="x" />
        </button>
      )}
    </div>
  );
}
