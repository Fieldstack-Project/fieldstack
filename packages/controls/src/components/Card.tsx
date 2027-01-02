import { useId, type ReactNode } from 'react';

import type { IconName } from '../icons.js';
import { Icon } from './Icon.js';
import { InfoTip } from './InfoTip.js';

export interface CardProps {
  title?: ReactNode;
  /** 제목의 단계. 페이지 제목(h1) 바로 아래 카드는 2 */
  headingLevel?: 2 | 3 | 4;
  description?: ReactNode;
  /** 제목 옆 (i)에 넣을 자세한 설명 (제목이 글자일 때만) */
  info?: string;
  icon?: IconName;
  /** 제목 오른쪽의 단추 */
  actions?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  className?: string;
}

export function Card({
  title,
  headingLevel = 2,
  description,
  info,
  icon,
  actions,
  footer,
  children,
  className = '',
}: CardProps) {
  const titleId = useId();
  const Heading = `h${headingLevel}` as const;
  const hasHeader = title !== undefined || description !== undefined || actions !== undefined;
  return (
    <section className={`fs-card ${className}`.trim()} aria-labelledby={title !== undefined ? titleId : undefined}>
      {hasHeader && (
        <div className="fs-card-header">
          {icon && <Icon name={icon} size="lg" className="fs-card-icon" />}
          <div className="fs-card-heading">
            {title !== undefined && (
              <div className="fs-card-name">
                <Heading className="fs-card-title" id={titleId}>
                  {title}
                </Heading>
                {info && typeof title === 'string' && <InfoTip about={title} text={info} />}
              </div>
            )}
            {description !== undefined && <p className="fs-card-desc">{description}</p>}
          </div>
          {actions !== undefined && <div className="fs-card-actions">{actions}</div>}
        </div>
      )}
      {children !== undefined && <div className="fs-card-body">{children}</div>}
      {footer !== undefined && <div className="fs-card-footer">{footer}</div>}
    </section>
  );
}
