import type { ReactNode } from 'react';

import { Icon } from './Icon.js';

export interface PageHeaderProps {
  title: ReactNode;
  /** 제목의 id — 화면 전체를 aria-labelledby 로 이름 지을 때 */
  titleId?: string;
  description?: ReactNode;
  /** 제목 위의 "목록" 같은 돌아가기 링크 */
  back?: { label: string; href: string };
  /** 오른쪽 단추 (중요한 것 하나와 나머지) */
  actions?: ReactNode;
  className?: string;
}

/** 화면 맨 위의 제목 줄. 화면마다 하나(h1) */
export function PageHeader({ title, titleId, description, back, actions, className = '' }: PageHeaderProps) {
  return (
    <header className={`fs-page-header ${className}`.trim()}>
      {back && (
        <a className="fs-page-header-back" href={back.href}>
          <Icon name="chevron-left" />
          {back.label}
        </a>
      )}
      <div className="fs-page-header-row">
        <div className="fs-page-header-text">
          <h1 className="fs-page-header-title" id={titleId}>
            {title}
          </h1>
          {description !== undefined && <p className="fs-page-header-desc">{description}</p>}
        </div>
        {actions !== undefined && <div className="fs-page-header-actions">{actions}</div>}
      </div>
    </header>
  );
}
