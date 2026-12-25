import { describe, expect, it } from 'vitest';

import { checkProductionSecrets } from './secret-check';

// 운영 모드 비밀값 확인 (F5 후속): 설치 마법사 첫 화면 경고용. 이름·문제 종류만, 값은 절대 없음.

const LONG_A = 'a'.repeat(40);
const LONG_B = 'b'.repeat(48);

describe('운영 모드 비밀값 확인', () => {
  it('운영 모드가 아니면 확인하지 않음', () => {
    expect(checkProductionSecrets({ NODE_ENV: 'development' })).toBeNull();
    expect(checkProductionSecrets({})).toBeNull();
  });

  it('둘 다 있고 충분히 길면 경고 없음', () => {
    expect(checkProductionSecrets({ NODE_ENV: 'production', JWT_SECRET: LONG_A, JWT_REFRESH_SECRET: LONG_B })).toBeNull();
  });

  it('없거나 짧으면 이름·문제 종류만 — 값·길이는 넣지 않음', () => {
    const shortValue = 'short-secret-value-xyz';
    const check = checkProductionSecrets({
      NODE_ENV: 'production',
      JWT_REFRESH_SECRET: shortValue,
      FIELDSTACK_RUNTIME: 'container',
    });
    expect(check).toEqual({
      runtime: 'container',
      platform: null,
      warnings: [
        { name: 'JWT_SECRET', problem: 'missing', blocksInstall: true },
        { name: 'JWT_REFRESH_SECRET', problem: 'too_short', blocksInstall: true },
      ],
    });
    expect(JSON.stringify(check)).not.toContain(shortValue);
  });

  it('JWT_REFRESH_SECRET만 없으면 경고하지만 설치는 막지 않음, 실행 방식을 알려 줌', () => {
    const check = checkProductionSecrets({ NODE_ENV: 'production', JWT_SECRET: LONG_A, INVOCATION_ID: 'x' });
    expect(check?.warnings).toEqual([{ name: 'JWT_REFRESH_SECRET', problem: 'missing', blocksInstall: false }]);
    expect(check?.runtime).toBe('systemd');
    expect(checkProductionSecrets({ NODE_ENV: 'production', JWT_SECRET: LONG_A, RAILWAY_PROJECT_ID: 'p' })?.platform).toBe('railway');
  });
});
