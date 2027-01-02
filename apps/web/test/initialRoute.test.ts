import { describe, expect, it } from 'vitest';

import { getInitialRoute, signedInHash } from '../src/routeConfig';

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

describe('쓰는 중에 주소가 바뀔 때', () => {
  it('로그인한 채 로그인·모르는 주소로 오면 홈 주소로 바꾼다 (뒤로 가기로 로그인 화면이 다시 나오지 않게)', () => {
    expect(['#login', '#nope', ''].map((h) => signedInHash(h, true))).toEqual(['#home', '#home', '#home']);
    expect(signedInHash('#ledger/import', true)).toBe('#ledger/import');
  });

  it('로그인하지 않았으면 그대로', () => {
    expect(signedInHash('#login', false)).toBe('#login');
  });
});
