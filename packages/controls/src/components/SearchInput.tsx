import { useEffect, useRef, type InputHTMLAttributes } from 'react';

import { controlLabels } from '../labels.js';
import { Icon } from './Icon.js';

export interface SearchInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  onSearch?: (value: string) => void;
  debounceMs?: number;
  onClear?: () => void;
}

export function SearchInput({
  onSearch,
  debounceMs = 300,
  onClear,
  value,
  onChange,
  className = '',
  ...props
}: SearchInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!onSearch || typeof value !== 'string') return;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => onSearch(value), debounceMs);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [value, debounceMs, onSearch]);

  const handleClear = () => {
    onClear?.();
    onSearch?.('');
    // 단추가 사라지므로 이어서 적을 수 있게 칸으로 돌아간다
    inputRef.current?.focus();
  };

  return (
    <div className={`fs-search-wrap ${className}`}>
      <Icon name="search" className="fs-search-icon" />
      <input
        {...props}
        ref={inputRef}
        type="search"
        value={value}
        onChange={onChange}
        className="fs-input"
        style={{ paddingLeft: 32, paddingRight: value ? 30 : undefined }}
        autoComplete="off"
      />
      {value && (
        <button
          type="button"
          className="fs-search-clear"
          onClick={handleClear}
          aria-label={controlLabels().clearSearch}
          tabIndex={-1}
        >
          <Icon name="x" />
        </button>
      )}
    </div>
  );
}
