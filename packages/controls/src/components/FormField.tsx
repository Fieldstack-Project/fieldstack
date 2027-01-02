import type { ReactNode } from 'react';

import { InfoTip } from './InfoTip.js';

export interface FormFieldProps {
  label?: string;
  helpText?: string;
  /** 이름 옆 (i)에 넣을 자세한 설명 (이름이 있을 때만) */
  info?: string;
  error?: string;
  required?: boolean;
  children: ReactNode;
  className?: string;
  htmlFor?: string;
}

export function FormField({
  label,
  helpText,
  info,
  error,
  required = false,
  children,
  className = '',
  htmlFor,
}: FormFieldProps) {
  const name = label && (
    <label className="fs-field-label" htmlFor={htmlFor}>
      {label}
      {required && (
        <span className="fs-field-required" aria-hidden="true">
          *
        </span>
      )}
    </label>
  );
  return (
    <div className={`fs-field ${className}`}>
      {name && info ? (
        <div className="fs-field-name">
          {name}
          <InfoTip about={label} text={info} />
        </div>
      ) : (
        name
      )}
      {children}
      {helpText && !error && <p className="fs-field-help">{helpText}</p>}
      {error && (
        <p className="fs-field-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
