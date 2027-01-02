import type { ReactNode, Ref } from "react";

import { Icon, type IconName } from "@fieldstack/controls";

import "../styles/settings.css";

interface SettingsSectionProps {
  /** 제목의 id 를 만들 이름 */
  id: string;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  ref?: Ref<HTMLElement>;
}

/** 설정 화면의 한 묶음: 왼쪽에 제목과 설명, 오른쪽에 카드 */
export function SettingsSection({ id, title, description, children, ref }: SettingsSectionProps) {
  return (
    <section ref={ref} className="settings-section" aria-labelledby={`settings-${id}`}>
      <div className="settings-section-head">
        <h2 id={`settings-${id}`}>{title}</h2>
        {description !== undefined && <p>{description}</p>}
      </div>
      <div className="settings-section-body">{children}</div>
    </section>
  );
}

interface SettingsRowProps {
  label: ReactNode;
  /** 오른쪽 칸의 id — 이름을 눌러도 그 칸이 골라진다 */
  htmlFor?: string;
  hint?: ReactNode;
  icon?: IconName;
  children?: ReactNode;
}

/** 카드 안의 한 줄: 이름·설명과 오른쪽의 칸 하나. 칸에는 aria-describedby={`${htmlFor}-hint`} 를 줄 것 */
export function SettingsRow({ label, htmlFor, hint, icon, children }: SettingsRowProps) {
  return (
    <li className="settings-row">
      {icon && <Icon name={icon} size="lg" className="settings-row-icon" />}
      <div className="settings-row-text">
        {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span className="settings-row-label">{label}</span>}
        {hint !== undefined && <p id={htmlFor && `${htmlFor}-hint`}>{hint}</p>}
      </div>
      {children !== undefined && <div className="settings-row-control">{children}</div>}
    </li>
  );
}
