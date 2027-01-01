import { useId, type ReactNode } from 'react';

import { controlLabels } from '../labels.js';
import { useDialog } from '../use-dialog.js';
import { Icon } from './Icon.js';

export type ModalSize = 'sm' | 'md' | 'lg';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: ModalSize;
  className?: string;
  /** false 면 사용자가 닫을 수 없다 — 닫기 단추가 없고 Esc·바깥 누르기도 듣지 않는다 (끝날 때까지 기다리는 창). 기본 true */
  dismissible?: boolean;
}

const SIZE_CLASS: Record<ModalSize, string> = {
  sm: 'fs-modal-sm',
  md: 'fs-modal-md',
  lg: 'fs-modal-lg',
};

export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  size = 'md',
  className = '',
  dismissible = true,
}: ModalProps) {
  const titleId = useId();
  const panel = useDialog(open, dismissible ? onClose : undefined);

  if (!open) return null;

  return (
    <div
      className="fs-modal-overlay"
      onClick={(e) => {
        if (dismissible && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panel}
        className={`fs-modal ${SIZE_CLASS[size]} ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
      >
        {title && (
          <div className="fs-modal-header">
            <h2 className="fs-modal-title" id={titleId}>
              {title}
            </h2>
            {dismissible && (
              <button
                type="button"
                className="fs-modal-close"
                onClick={onClose}
                aria-label={controlLabels().close}
              >
                <Icon name="x" />
              </button>
            )}
          </div>
        )}
        <div className="fs-modal-body">{children}</div>
        {footer && <div className="fs-modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
