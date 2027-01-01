import { useId, type ReactNode } from 'react';

import { controlLabels } from '../labels.js';
import { useDialog } from '../use-dialog.js';
import { Icon } from './Icon.js';

export type DrawerSide = 'left' | 'right' | 'bottom';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  side?: DrawerSide;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}

/** 화면 가장자리에서 나오는 창. 열면 초점이 안으로 들어가 머물고, 닫으면 열기 전 자리로 돌아간다 */
export function Drawer({ open, onClose, title, side = 'right', children, footer, className = '' }: DrawerProps) {
  const titleId = useId();
  const panel = useDialog(open, onClose);

  if (!open) return null;

  return (
    <div
      className={`fs-drawer-overlay fs-drawer-overlay-${side}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panel}
        className={`fs-drawer fs-drawer-${side} ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="fs-modal-header">
          <h2 className="fs-modal-title" id={titleId}>
            {title}
          </h2>
          <button type="button" className="fs-modal-close" onClick={onClose} aria-label={controlLabels().close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="fs-drawer-body">{children}</div>
        {footer && <div className="fs-modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
