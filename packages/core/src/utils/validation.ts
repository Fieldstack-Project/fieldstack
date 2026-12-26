export function isNonEmpty(value: string): boolean {
  return value.trim().length > 0;
}

export function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// ─── Password Policy ──────────────────────────────────────────
/*
 * 비밀번호 규칙 — 서버(검사)와 화면(입력하는 동안 ✓/✗)이 함께 쓰는 한 곳.
 * 여기를 바꾸면 양쪽이 같이 바뀐다 (화면에 따로 베낀 규칙은 언젠가 어긋나므로 두지 않는다).
 *
 * 오너 결정 2026-12-26 (볼트 결정 #6): TREK(liketrek/TREK `shared/src/auth/password-policy.ts`) 방식,
 * 길이는 Fieldstack 기준.
 * - 12자 이상 128자 이하 (128은 너무 긴 입력만 막는 용도. 글자 수는 유니코드 글자 단위)
 * - 영어 대문자·소문자·숫자·특수문자 각 1개 이상
 * - 같은 글자만 반복(aaaaaaaaaaaa) 거부, 흔한 비밀번호 목록 거부(대소문자 무시)
 * - 이미 있는 계정은 강제로 바꾸게 하지 않는다 (다음에 바꿀 때부터 이 규칙)
 */
export const PASSWORD_POLICY = {
  minLength: 12,
  maxLength: 128,
} as const;

/**
 * 흔한 비밀번호 (소문자로 비교). TREK 목록(8자 이상)을 바탕으로, 12자 이상이면서
 * 대문자·소문자·숫자·특수문자 규칙을 통과할 수 있어 규칙만으로는 걸러지지 않는 것 위주.
 */
const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  'password1234',
  'password123!',
  'password!234',
  'password@123',
  'password#123',
  'password1234!',
  'password12345',
  'password123456',
  'p@ssword1234',
  'p@ssw0rd1234',
  'p@ssw0rd123!',
  'p@$$w0rd1234',
  'passw0rd1234',
  'passw0rd123!',
  'passwordpassword',
  'qwerty123456',
  'qwerty123456!',
  'qwerty@12345',
  'qwerty!23456',
  'qwerty123!@#',
  'qwertyuiop12',
  'qwertyuiop1!',
  'qwertyuiop123',
  '1q2w3e4r5t6y',
  '1q2w3e4r5t6y!',
  'q1w2e3r4t5y6',
  '1qaz2wsx3edc',
  '1qaz@wsx3edc',
  '1qaz!qaz1qaz',
  'zaq12wsxcde3',
  'zaq1@wsxcde3',
  'abc123456789',
  'abcd12345678',
  'abc123!@#abc',
  'iloveyou1234',
  'iloveyou123!',
  'welcome12345',
  'welcome@1234',
  'welcome123!@',
  'admin1234567',
  'admin@123456',
  'admin123456!',
  'administrator1',
  'administrator1!',
  'changeme1234',
  'changeme123!',
  'letmein12345',
  'letmein123!@',
  'trustno1trustno1',
  'monkey123456',
  'dragon123456',
  'football1234',
  'baseball1234',
  'superman1234',
  'sunshine1234',
  'princess1234',
  'starwars1234',
  'whatever1234',
  'fieldstack123',
  'fieldstack1234',
  'fieldstack123!',
  'fieldstack@123',
  'fieldstack!234',
]);

/** 화면이 새 비밀번호 아래에 보여 주는 규칙 (각각 통과·미통과) */
export const PASSWORD_RULES = ['length', 'upper', 'lower', 'digit', 'special', 'notCommon'] as const;
export type PasswordRule = (typeof PASSWORD_RULES)[number];

/** 비밀번호를 거절하는 이유 — 화면이 번역할 수 있는 코드 */
export type PasswordProblem =
  | 'tooShort'
  | 'tooLong'
  | 'repetitive'
  | 'common'
  | 'noUpper'
  | 'noLower'
  | 'noDigit'
  | 'noSpecial';

/** 거절 이유의 한국어 문구 (서버 응답의 error, 번역 없는 곳의 기본 문구) */
export const PASSWORD_PROBLEM_MESSAGES: Record<PasswordProblem, string> = {
  tooShort: `${PASSWORD_POLICY.minLength}자 이상이어야 합니다.`,
  tooLong: `${PASSWORD_POLICY.maxLength}자 이하여야 합니다.`,
  repetitive: '같은 글자만 반복한 비밀번호는 쓸 수 없습니다.',
  common: '너무 흔한 비밀번호입니다. 다른 비밀번호를 고르세요.',
  noUpper: '영어 대문자를 포함해야 합니다.',
  noLower: '영어 소문자를 포함해야 합니다.',
  noDigit: '숫자를 포함해야 합니다.',
  noSpecial: '특수문자를 포함해야 합니다.',
};

/** 글자 수 (유니코드 글자 단위 — 이모지·한글 한 글자도 1) */
export function passwordLength(value: string): number {
  return Array.from(value).length;
}

/** 거절 이유 목록 (통과하면 빈 배열). 순서: 길이 → 반복 → 흔함 → 글자 종류 */
export function passwordProblems(value: string): PasswordProblem[] {
  const problems: PasswordProblem[] = [];
  const length = passwordLength(value);
  if (length < PASSWORD_POLICY.minLength) problems.push('tooShort');
  if (length > PASSWORD_POLICY.maxLength) problems.push('tooLong');
  if (/^(.)\1+$/su.test(value)) problems.push('repetitive');
  if (COMMON_PASSWORDS.has(value.toLowerCase())) problems.push('common');
  if (!/[A-Z]/.test(value)) problems.push('noUpper');
  if (!/[a-z]/.test(value)) problems.push('noLower');
  if (!/\d/.test(value)) problems.push('noDigit');
  if (!/[^a-zA-Z0-9]/.test(value)) problems.push('noSpecial');
  return problems;
}

/** 규칙마다 통과했는지 — 화면이 입력하는 동안 ✓/✗로 보여 준다 (빈 값은 모두 미통과) */
export function passwordRuleStates(value: string): Record<PasswordRule, boolean> {
  const p = new Set(passwordProblems(value));
  return {
    length: !p.has('tooShort') && !p.has('tooLong'),
    upper: !p.has('noUpper'),
    lower: !p.has('noLower'),
    digit: !p.has('noDigit'),
    special: !p.has('noSpecial'),
    notCommon: value.length > 0 && !p.has('repetitive') && !p.has('common'),
  };
}

export interface PasswordValidationResult {
  valid: boolean;
  /** 거절 이유 코드 (화면은 이것을 번역해서 보여 준다) */
  problems: PasswordProblem[];
  /** 거절 이유 한국어 문구 (problems와 같은 순서) */
  errors: string[];
}

/**
 * 비밀번호 규칙 검사. 서버는 비밀번호를 정하는 모든 곳(설치 마법사 관리자, 초대 링크로 가입·복구 토큰으로
 * 새 비밀번호, 비밀번호 변경)에서 이 함수로 검사하고, 화면은 같은 함수로 미리 보여 준다.
 */
export function validatePassword(value: string): PasswordValidationResult {
  const problems = passwordProblems(value);
  return { valid: problems.length === 0, problems, errors: problems.map((p) => PASSWORD_PROBLEM_MESSAGES[p]) };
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
