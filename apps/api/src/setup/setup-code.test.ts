import { describe, expect, it } from 'vitest';

import { SETUP_CODE_ENV, SetupCode } from './setup-code';

describe('설치 코드', () => {
  it('만들 때마다 다르고, 대소문자·하이픈·공백을 무시하고 맞춘다', () => {
    const a = SetupCode.create({});
    const b = SetupCode.create({});
    expect(a.display()).not.toBe(b.display());
    expect(a.display()).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(a.verify(a.display())).toBe(true);
    expect(a.verify(a.display().toLowerCase().replace(/-/g, ' '))).toBe(true);
    expect(a.verify(b.display())).toBe(false);
    expect(a.verify('')).toBe(false);
    expect(a.verify(undefined)).toBe(false);
  });

  it('환경변수로 정하면 그 값을 쓰고, 로그에는 값을 보이지 않는다', () => {
    const c = SetupCode.create({ [SETUP_CODE_ENV]: 'my-fixed-code-1' });
    expect(c.fromEnv).toBe(true);
    expect(c.verify('MY-FIXED-CODE-1')).toBe(true);
    expect(c.display()).not.toContain('my-fixed');
  });

  it('너무 짧은 환경변수 코드는 거부', () => {
    expect(() => SetupCode.create({ [SETUP_CODE_ENV]: 'abc' })).toThrow();
  });
});
