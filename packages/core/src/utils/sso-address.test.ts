import { describe, expect, it } from 'vitest';

import { checkSsoAddress, isLoopbackHostname, ssoOrigins, ssoRedirectUris } from './sso-address.js';

describe('싱글 사인온 돌아올 주소', () => {
  it('보안 탭 값이 먼저, 없으면 서버 설정 (http·IP도 됨, 주소가 아닌 값은 뺌)', () => {
    expect(ssoOrigins(['https://a.example.test'], ['https://b.example.test'])).toEqual(['https://a.example.test']);
    expect(ssoOrigins([], ['http://192.168.0.5:3000/', null, 'nope', 'ftp://x', 'http://192.168.0.5:3000'])).toEqual([
      'http://192.168.0.5:3000',
    ]);
    expect(ssoOrigins([], [undefined])).toEqual([]);
  });

  it('정해 둔 주소가 있으면 그 주소와 서버 컴퓨터에서만', () => {
    const origins = ['https://fs.example.test'];
    expect(checkSsoAddress('https://fs.example.test', origins)).toEqual({ ok: true, origin: 'https://fs.example.test' });
    expect(checkSsoAddress('http://127.0.0.1:3000', origins).ok).toBe(true);
    expect(checkSsoAddress('http://localhost:3000', origins).ok).toBe(true);
    expect(checkSsoAddress('http://fs.example.test', origins)).toEqual({ ok: false, issue: 'other_address' });
    expect(checkSsoAddress('https://127.0.0.1.evil.test', origins).ok).toBe(false);
    expect(checkSsoAddress('', origins)).toEqual({ ok: false, issue: 'invalid' });
    expect(checkSsoAddress('http://192.168.0.5:3000', []).ok).toBe(true);
  });

  it('등록할 돌아올 주소: 정해 둔 주소 + 지금 연 주소(되는 곳일 때만)', () => {
    expect(ssoRedirectUris([], 'http://127.0.0.1:3170')).toEqual(['http://127.0.0.1:3170/auth/oidc/callback']);
    expect(ssoRedirectUris(['https://fs.example.test'], 'https://other.example.test')).toEqual([
      'https://fs.example.test/auth/oidc/callback',
    ]);
    expect(ssoRedirectUris(['https://fs.example.test'], 'http://localhost:3000')).toEqual([
      'https://fs.example.test/auth/oidc/callback',
      'http://localhost:3000/auth/oidc/callback',
    ]);
  });

  it('루프백 이름', () => {
    expect(['localhost', 'a.localhost', '127.0.0.1', '127.1.2.3', '[::1]'].every(isLoopbackHostname)).toBe(true);
    expect(['127.0.0.1.evil.test', 'example.test', '10.0.0.1'].some(isLoopbackHostname)).toBe(false);
  });
});
