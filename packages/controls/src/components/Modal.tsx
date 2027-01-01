import { useEffect, useRef, type ReactNode } from 'react';

import { controlLabels } from '../labels.js';
import { closeModalLayer, isTopModalLayer, openModalLayer } from '../modal-stack.js';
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
}: ModalProps) {
  // onClose가 렌더마다 새 함수여도 창 순서가 바뀌지 않게 ref로 둔다
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    // 여러 창이 겹쳐 있으면 Esc는 맨 위(가장 나중에 연) 창만 닫는다
    const layer = openModalLayer();
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isTopModalLayer(layer)) onCloseRef.current();
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      closeModalLayer(layer);
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fs-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={title ? 'fs-modal-title' : undefined}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`fs-modal ${SIZE_CLASS[size]} ${className}`}>
        {title && (
          <div className="fs-modal-header">
            <h2 className="fs-modal-title" id="fs-modal-title">
              {title}
            </h2>
            <button
              type="button"
              className="fs-modal-close"
              onClick={onClose}
              aria-label={controlLabels().close}
            >
              <Icon name="x" />
            </button>
          </div>
        )}
        <div className="fs-modal-body">{children}</div>
        {footer && <div className="fs-modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
