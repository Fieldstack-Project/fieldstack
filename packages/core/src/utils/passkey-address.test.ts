import { describe, expect, it } from 'vitest';

import { checkPasskeyAddress, passkeyPublicOrigin } from './passkey-address.js';

describe('패스키를 쓸 수 있는 주소', () => {
  it('https 이름·localhost는 되고, http·IP는 이유와 함께 안 된다', () => {
    expect(checkPasskeyAddress('https://fieldstack.example.ts.net', null)).toEqual({
      ok: true,
      rpId: 'fieldstack.example.ts.net',
      origin: 'https://fieldstack.example.ts.net',
    });
    expect(checkPasskeyAddress('http://localhost:3160', null)).toEqual({
      ok: true,
      rpId: 'localhost',
      origin: 'http://localhost:3160',
    });
    expect(checkPasskeyAddress('http://nas.local:3000', null)).toEqual({
      ok: false,
      issue: 'insecure',
    });
    expect(checkPasskeyAddress('http://127.0.0.1:3160', null)).toEqual({
      ok: false,
      issue: 'ip_address',
    });
    expect(checkPasskeyAddress('https://192.168.0.5', null)).toEqual({
      ok: false,
      issue: 'ip_address',
    });
    expect(checkPasskeyAddress('https://[::1]:3000', null)).toEqual({
      ok: false,
      issue: 'ip_address',
    });
    expect(checkPasskeyAddress('null', null)).toEqual({ ok: false, issue: 'invalid' });
    // localhost처럼 보이게 만든 이름은 localhost가 아니다
    expect(checkPasskeyAddress('http://localhost.evil.test', null)).toEqual({
      ok: false,
      issue: 'insecure',
    });
  });

  it('PUBLIC_URL이 있으면 그 주소와 localhost만', () => {
    const pub = passkeyPublicOrigin('https://fs.example.com/');
    expect(pub).toBe('https://fs.example.com');
    expect(checkPasskeyAddress('https://fs.example.com', pub).ok).toBe(true);
    expect(checkPasskeyAddress('http://localhost:3000', pub).ok).toBe(true);
    // 다른 이름·다른 포트·http·IP
    for (const other of [
      'https://evil.example.com',
      'https://fs.example.com:8443',
      'http://fs.example.com',
      'http://192.168.0.5:3000',
    ]) {
      expect(checkPasskeyAddress(other, pub)).toEqual({ ok: false, issue: 'other_address' });
    }
  });

  it('패스키에 쓸 수 없는 PUBLIC_URL(http·IP)은 정해 두지 않은 것으로 본다', () => {
    expect(passkeyPublicOrigin('http://192.168.0.5:3000')).toBeNull();
    expect(passkeyPublicOrigin('http://nas.local')).toBeNull();
    expect(passkeyPublicOrigin(undefined)).toBeNull();
  });
});
