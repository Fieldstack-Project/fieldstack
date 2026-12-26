// 브라우저 언어로 지원 언어 고르기 (5부 F5 후속).
// 로그인 전 화면(설치 마법사·로그인)은 이 기기에 고른 언어(fs_language)가 없으면 브라우저 언어를 따른다.
// 로그인 뒤 개인 언어를 아직 아무도 정하지 않았으면 서버가 같은 규칙으로 한 번 정한다 (detect-language).

export const SUPPORTED_LANGUAGES = ['ko', 'en'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];
/** 서버 기본 언어(DEFAULT_LANGUAGE)를 아직 모를 때 */
export const DEFAULT_LANGUAGE: SupportedLanguage = 'en';

export function isSupportedLanguage(v: string | null | undefined): v is SupportedLanguage {
  return v === 'ko' || v === 'en';
}

/** 'ko-KR'·'en_US'처럼 지역이 붙어도 앞부분으로 맞춘다. 맞는 것이 없으면 fallback */
export function pickSupportedLanguage(
  candidates: readonly (string | null | undefined)[],
  fallback: SupportedLanguage = DEFAULT_LANGUAGE,
): SupportedLanguage {
  for (const tag of candidates) {
    const primary = (tag ?? '').trim().toLowerCase().split(/[-_]/)[0];
    if (isSupportedLanguage(primary)) return primary;
  }
  return fallback;
}

/** 브라우저가 알려 주는 언어 목록 (navigator.languages → navigator.language) */
export function browserLanguages(): string[] {
  if (typeof navigator === 'undefined') return [];
  const list = Array.isArray(navigator.languages) ? [...navigator.languages] : [];
  if (list.length === 0 && navigator.language) list.push(navigator.language);
  return list;
}

/** 처음 화면 언어: 이 기기에 고른 값 → 브라우저 언어 → 기본값 (서버 상태를 읽은 뒤에는 서버 기본 언어) */
export function initialLanguage(
  saved: string | null | undefined,
  browser: readonly string[],
  fallback: SupportedLanguage = DEFAULT_LANGUAGE,
): SupportedLanguage {
  if (isSupportedLanguage(saved)) return saved;
  return pickSupportedLanguage(browser, fallback);
}
