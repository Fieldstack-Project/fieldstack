import { useEffect, useRef } from 'react';

import { controlLabels } from '../labels.js';

export interface PinInputProps {
  /** 최대 자릿수 (숫자만 받음). 관리자 PIN은 새로 정할 때 6, 확인할 때 12 */
  length?: number;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  disabled?: boolean;
  /** 창을 열면 바로 칠 수 있게. 확인하느라 잠깐 꺼졌다 켜질 때도 초점을 돌려준다 */
  autoFocus?: boolean;
  className?: string;
  /** FormField 의 htmlFor 와 같은 값 — 주면 그 이름으로 읽힌다 */
  id?: string;
}

export function PinInput({
  length = 4,
  value,
  onChange,
  error,
  disabled = false,
  autoFocus = false,
  className = '',
  id,
}: PinInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  // 꺼진 칸은 초점을 잃는다 — 틀린 뒤 다시 켜지면 그대로 이어 칠 수 있게
  useEffect(() => {
    if (autoFocus && !disabled) inputRef.current?.focus();
  }, [autoFocus, disabled]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const sanitized = e.target.value.replace(/\D/g, '').slice(0, length);
    onChange(sanitized);
  };

  return (
    <div className={`fs-pin-wrap ${className}`}>
      <input
        ref={inputRef}
        id={id}
        type="password"
        inputMode="numeric"
        className={['fs-pin-input', error ? 'fs-pin-input-error' : ''].filter(Boolean).join(' ')}
        value={value}
        onChange={handleChange}
        maxLength={length}
        disabled={disabled}
        autoFocus={autoFocus}
        autoComplete="off"
        aria-label={id ? undefined : controlLabels().pinInput}
        aria-invalid={error ? true : undefined}
      />
      {error && (
        <p className="fs-pin-error" role="alert">{error}</p>
      )}
    </div>
  );
}
