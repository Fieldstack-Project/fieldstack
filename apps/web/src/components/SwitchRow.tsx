import type { ReactNode } from "react";

import { InfoTip, Switch } from "@fieldstack/controls";

import "../styles/switch-row.css";

interface SwitchRowProps {
  id: string;
  label: string;
  /** 이름 아래 짧은 한 줄 */
  hint?: ReactNode;
  /** 이름 옆 (i)에 넣을 자세한 설명 */
  info?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}

/** 켜고 끄는 항목 한 줄: 이름 + (i), 아래 짧은 설명, 오른쪽에 스위치 */
export function SwitchRow({ id, label, hint, info, checked, disabled, onChange }: SwitchRowProps) {
  return (
    <div className="switch-row">
      <div className="switch-row-text">
        <div className="switch-row-name">
          <label htmlFor={id}>{label}</label>
          {info && <InfoTip about={label} text={info} />}
        </div>
        {hint !== undefined && <p id={`${id}-hint`}>{hint}</p>}
      </div>
      <Switch
        id={id}
        aria-describedby={hint !== undefined ? `${id}-hint` : undefined}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
    </div>
  );
}
