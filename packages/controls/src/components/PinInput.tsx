import { useRef } from 'react';

import { controlLabels } from '../labels.js';

export interface PinInputProps {
  /** 최대 자릿수 (숫자만 받음). 관리자 PIN은 새로 정할 때 6, 확인할 때 12 */
  length?: number;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  disabled?: boolean;
  className?: string;
}

export function PinInput({
  length = 4,
  value,
  onChange,
  error,
  disabled = false,
  className = '',
}: PinInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const sanitized = e.target.value.replace(/\D/g, '').slice(0, length);
    onChange(sanitized);
  };

  return (
    <div className={`fs-pin-wrap ${className}`}>
      <input
        ref={inputRef}
        type="password"
        inputMode="numeric"
        className={['fs-pin-input', error ? 'fs-pin-input-error' : ''].filter(Boolean).join(' ')}
        value={value}
        onChange={handleChange}
        maxLength={length}
        disabled={disabled}
        autoComplete="off"
        aria-label={controlLabels().pinInput}
        aria-invalid={error ? true : undefined}
      />
      {error && (
        <p className="fs-pin-error" role="alert">{error}</p>
      )}
    </div>
  );
}
