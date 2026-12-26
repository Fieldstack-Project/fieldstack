import { describe, expect, it } from 'vitest';

import { getInitialRoute } from '../src/routeConfig';

describe('앱을 열 때의 첫 화면', () => {
  it('로그인이 남아 있으면 주소에 화면이 없어도 로그인 화면이 아니라 홈', () => {
    expect(getInitialRoute('', true)).toBe('home');
    expect(getInitialRoute('#login', true)).toBe('home');
  });

  it('주소에 적힌 화면은 그대로, 로그인이 없으면 로그인 화면', () => {
    expect(getInitialRoute('#ledger/import', true)).toBe('ledger');
    expect(getInitialRoute('#invite/abc', true)).toBe('invite');
    expect(getInitialRoute('', false)).toBe('login');
  });
});
