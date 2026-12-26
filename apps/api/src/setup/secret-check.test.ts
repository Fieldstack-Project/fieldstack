import { describe, expect, it } from 'vitest';

import { checkJwtSecrets } from './secret-check';

// 환경변수로 정한 JWT 비밀값 확인 (F5 후속): 설치 마법사 첫 화면 경고용. 이름·문제 종류만, 값은 절대 없음.

const LONG_A = 'a'.repeat(40);
const LONG_B = 'b'.repeat(48);

describe('JWT 비밀값 확인', () => {
  it('없거나 비어 있으면 저절로 만들므로 경고 없음 (운영 모드도)', () => {
    expect(checkJwtSecrets({})).toBeNull();
    expect(checkJwtSecrets({ NODE_ENV: 'production' })).toBeNull();
    expect(checkJwtSecrets({ NODE_ENV: 'production', JWT_SECRET: '', JWT_REFRESH_SECRET: '  ' })).toBeNull();
  });

  it('충분히 길면 경고 없음', () => {
    expect(checkJwtSecrets({ JWT_SECRET: LONG_A, JWT_REFRESH_SECRET: LONG_B })).toBeNull();
  });

  it('짧으면 이름·문제 종류만 — 값·길이는 넣지 않음', () => {
    const shortValue = 'short-secret-value-xyz';
    const check = checkJwtSecrets({
      JWT_SECRET: LONG_A,
      JWT_REFRESH_SECRET: shortValue,
      FIELDSTACK_RUNTIME: 'container',
    });
    expect(check).toEqual({
      runtime: 'container',
      platform: null,
      warnings: [{ name: 'JWT_REFRESH_SECRET', problem: 'too_short' }],
    });
    expect(JSON.stringify(check)).not.toContain(shortValue);
  });

  it('어디에서 고치는지 고르려고 실행 방식을 알려 줌', () => {
    expect(checkJwtSecrets({ JWT_SECRET: 'x', INVOCATION_ID: 'x' })?.runtime).toBe('systemd');
    expect(checkJwtSecrets({ JWT_SECRET: 'x', RAILWAY_PROJECT_ID: 'p' })?.platform).toBe('railway');
  });
});
