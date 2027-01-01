import { toIconName, type IconName } from '../icons.js';
import { Icon } from './Icon.js';

export interface EmptyStateProps {
  /** 아이콘 이름 (icons.ts). 저장소 밖 모듈이 예전처럼 이모지를 넘기면 기본 아이콘이 나온다 */
  icon?: IconName | (string & {});
  title: string;
  description?: string;
  action?: {
    label: string;
    icon?: IconName;
    onClick: () => void;
  };
  className?: string;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className = '',
}: EmptyStateProps) {
  return (
    <div className={`fs-empty ${className}`}>
      {icon && <Icon name={toIconName(icon)} size="xl" className="fs-empty-icon" />}
      <p className="fs-empty-title">{title}</p>
      {description && <p className="fs-empty-desc">{description}</p>}
      {action && (
        <div className="fs-empty-action">
          <button
            type="button"
            className="fs-btn fs-btn-primary"
            onClick={action.onClick}
          >
            {action.icon && <Icon name={action.icon} />}
            {action.label}
          </button>
        </div>
      )}
    </div>
  );
}
