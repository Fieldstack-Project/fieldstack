export function isNonEmpty(value: string): boolean {
  return value.trim().length > 0;
}

export function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// ─── Password Policy ──────────────────────────────────────────
export const PASSWORD_POLICY = {
  minLength: 12,
  maxLength: 20,
} as const;

export interface PasswordValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * 비밀번호 정책 검사 — 상세 오류 목록 반환
 * 조건: 12~20자, 영어 대문자, 소문자, 숫자, 특수문자 각 1자 이상 포함
 *
 * 이메일 인증은 lazy 방식으로 처리 (비밀번호 복구 시점에만 검증).
 * 계정 생성/변경 시에는 이 함수로만 비밀번호 유효성을 검사한다.
 */
export function validatePassword(value: string): PasswordValidationResult {
  const errors: string[] = [];

  if (value.length < PASSWORD_POLICY.minLength) {
    errors.push(`최소 ${PASSWORD_POLICY.minLength}자 이상이어야 합니다.`);
  }
  if (value.length > PASSWORD_POLICY.maxLength) {
    errors.push(`최대 ${PASSWORD_POLICY.maxLength}자 이하여야 합니다.`);
  }
  if (!/[a-z]/.test(value)) {
    errors.push("영어 소문자를 포함해야 합니다.");
  }
  if (!/[A-Z]/.test(value)) {
    errors.push("영어 대문자를 포함해야 합니다.");
  }
  if (!/\d/.test(value)) {
    errors.push("숫자를 포함해야 합니다.");
  }
  if (!/[^a-zA-Z0-9]/.test(value)) {
    errors.push("특수문자를 포함해야 합니다.");
  }

  return { valid: errors.length === 0, errors };
}

/** 단순 boolean 체크 — validatePassword 기반 */
export function isStrongPassword(value: string): boolean {
  return validatePassword(value).valid;
}

// ─── Admin PIN Policy ─────────────────────────────────────────
/**
 * 관리자 PIN 규칙.
 * - 새로 정하거나 바꿀 때: 숫자 4~6자리 (길수록 안전)
 * - 확인할 때: 숫자 4~12자리까지 받는다. 예전 설치 마법사가 4~12자리를 받았기 때문에,
 *   그때 정한 PIN도 다시 정하지 않고 계속 쓸 수 있게 한다.
 */
export const ADMIN_PIN_POLICY = {
  minLength: 4,
  maxLength: 6,
  legacyMaxLength: 12,
} as const;

export const ADMIN_PIN_HINT = '숫자 4~6자리 (길수록 안전합니다)';

/** 새 PIN으로 쓸 수 있는지 (숫자 4~6자리) */
export function isValidAdminPin(value: string): boolean {
  return /^\d{4,6}$/.test(value);
}

/**
 * 맞히기 쉬운 PIN인지 — 새 PIN을 정하거나 바꿀 때만 쓴다 (확인할 때는 쓰지 않음).
 *
 * 판단 기준 (숫자로만 된 문자열에 대해):
 * - 모든 자리가 같은 숫자: 1111, 00000, 999999
 * - 앞 자리보다 1씩 커지거나(오름) 1씩 작아지는(내림) 숫자가 끝까지 이어짐:
 *   0123, 1234, 23456, 4321, 987654
 * - 9 다음 0(또는 0 다음 9)으로 넘어가는 것은 이어진 것으로 보지 않는다.
 *   그래서 7890, 9012, 2109 등은 통과한다.
 * - 일부만 이어지거나(1235) 두 숫자가 번갈아 나오는 것(1212)은 막지 않는다.
 */
export function isEasyAdminPin(value: string): boolean {
  if (!/^\d{2,}$/.test(value)) return false;
  const digits = [...value].map(Number);
  const allSame = digits.every((d) => d === digits[0]);
  const step = (delta: number) => digits.every((d, i) => i === 0 || d - (digits[i - 1] ?? 0) === delta);
  return allSame || step(1) || step(-1);
}

export type NewAdminPinProblem = 'format' | 'easy';

/** 새 PIN 검사: 문제 없으면 null, 숫자 4~6자리가 아니면 'format', 쉬운 PIN이면 'easy' */
export function checkNewAdminPin(value: string): NewAdminPinProblem | null {
  if (!isValidAdminPin(value)) return 'format';
  if (isEasyAdminPin(value)) return 'easy';
  return null;
}

/** 쉬운 PIN을 거절할 때 서버가 보내는 문구 (웹은 i18n 문구를 씀) */
export const EASY_ADMIN_PIN_MESSAGE =
  '1111이나 1234처럼 쉬운 PIN은 쓸 수 없어요. 다른 숫자를 골라 주세요.';

/** PIN 확인 입력으로 받을 수 있는지 (숫자 4~12자리 — 예전에 정한 긴 PIN 호환) */
export function isAdminPinInput(value: string): boolean {
  return /^\d{4,12}$/.test(value);
}
