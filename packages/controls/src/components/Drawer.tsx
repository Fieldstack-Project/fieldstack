import { useEffect, useId, useRef, type ReactNode } from 'react';

import { trapTab } from '../focus-trap.js';
import { controlLabels } from '../labels.js';
import { closeModalLayer, isTopModalLayer, openModalLayer } from '../modal-stack.js';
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
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // 열기 전에 초점이 있던 곳. 안쪽의 autoFocus 가 초점을 가져가기 전(그리는 동안)에 적어 둔다
  const opener = useRef<Element | null>(null);
  if (!open) opener.current = null;
  else if (!opener.current && typeof document !== 'undefined') opener.current = document.activeElement;

  useEffect(() => {
    if (!open) return;
    const before = opener.current;
    const layer = openModalLayer();
    // 안쪽의 autoFocus 가 잡은 초점은 그대로 둔다
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (!isTopModalLayer(layer)) return;
      if (e.key === 'Escape') onCloseRef.current();
      else if (e.key === 'Tab' && panel.current) trapTab(e, panel.current);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      closeModalLayer(layer);
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, [open]);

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
