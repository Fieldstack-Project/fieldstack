import { describe, expect, it } from 'vitest';

import { parseAcceptLanguage, pickLanguage } from './user-prefs';

// 새 사용자의 화면 언어 고르기 (5부 F5 후속): 브라우저 목록 → Accept-Language → 서버 기본값

describe('언어 고르기', () => {
  it('Accept-Language는 q 값 순서, q=0·*는 뺌', () => {
    expect(parseAcceptLanguage('en;q=0.5, ko-KR, fr;q=0.8, de;q=0, *;q=0.1')).toEqual(['ko-KR', 'fr', 'en']);
    expect(parseAcceptLanguage(undefined)).toEqual([]);
    expect(parseAcceptLanguage('')).toEqual([]);
  });

  it('지역이 붙어도 앞부분으로 맞추고, 목록에서 처음 맞는 지원 언어', () => {
    expect(pickLanguage(['ko-KR'], undefined)).toBe('ko');
    expect(pickLanguage(['fr-CA', 'EN_gb', 'ko'], undefined)).toBe('en');
    expect(pickLanguage(['ja'], 'ko-KR,ko;q=0.9')).toBe('ko');
  });

  it('맞는 언어가 없으면 서버 기본값', () => {
    expect(pickLanguage(['ja', 'zh-CN'], 'de')).toBe('en');
    expect(pickLanguage(undefined, undefined)).toBe('en');
    expect(pickLanguage([], undefined, 'ko')).toBe('ko');
  });
});
