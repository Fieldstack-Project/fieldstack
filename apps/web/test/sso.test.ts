import { describe, expect, it } from 'vitest';

import en from '../src/i18n/locales/en.json';
import ko from '../src/i18n/locales/ko.json';
import { ssoErrorText, ssoReturnHash, ssoReturnId } from '../src/lib/sso';

// 싱글 사인온에서 돌아온 주소 읽기와 오류 문구 (5부 F5 ③)

const lookup = (dict: object, key: string): unknown =>
  key.split('.').reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], dict);

describe('싱글 사인온에서 돌아온 주소', () => {
  it('번호만 꺼내고, 모르는 모양이면 빈 글자, 다른 화면이면 null', () => {
    const id = 'a1'.repeat(32);
    expect(ssoReturnId(`#sso/${id}`)).toBe(id);
    expect(ssoReturnId('#sso/expired')).toBe('');
    expect(ssoReturnId('#sso/<script>')).toBe('');
    expect(ssoReturnId('#home')).toBeNull();
    expect(ssoReturnId('')).toBeNull();
  });

  it('돌아온 뒤 열 화면은 앱 안의 해시만', () => {
    expect(ssoReturnHash('#ledger/import')).toBe('#ledger/import');
    for (const bad of [null, '', 'https://evil.test', '//evil.test', '#sso/x', '#/x'])
      expect(ssoReturnHash(bad)).toBe('#login');
  });
});

describe('서버가 거절한 이유', () => {
  it('아는 코드는 모두 한국어·영어 문구가 있다', () => {
    const codes = [
      'OIDC_LOGIN_DISABLED', 'OIDC_ADDRESS', 'OIDC_UNREACHABLE', 'OIDC_EXPIRED', 'OIDC_CANCELLED', 'OIDC_FAILED',
      'OIDC_EMAIL_REQUIRED', 'OIDC_ACCOUNT_EXISTS', 'OIDC_NOT_REGISTERED', 'OIDC_LINK_TAKEN', 'OIDC_ALREADY_LINKED',
      'OIDC_CONFIRM_MISMATCH', 'LAST_OWN_LOGIN_METHOD', 'LAST_LOGIN_METHOD', 'ACCOUNT_DISABLED', 'IDENTITY_REQUIRED',
      'INVITE_INVALID', 'INVITE_EXPIRED', 'INVITE_USED_UP', 'INVITE_REVOKED', 'INVITE_EMAIL_MISMATCH', 'PASSKEY_REQUIRED',
    ];
    for (const dict of [ko, en]) {
      const t = ((key: string) => {
        const text = lookup(dict, key);
        expect(typeof text, key).toBe('string');
        return text;
      }) as unknown as Parameters<typeof ssoErrorText>[0];
      const server = ssoErrorText(t, 500, {});
      for (const code of codes) expect(ssoErrorText(t, 400, { code }), code).not.toBe(server);
    }
  });

  it('두 언어의 문구 이름이 같다', () => {
    const keys = (n: unknown, at = ''): string[] =>
      typeof n === 'object' && n !== null ? Object.entries(n).flatMap(([k, v]) => keys(v, `${at}.${k}`)) : [at];
    expect(keys(ko.sso)).toEqual(keys(en.sso));
    expect(keys(ko.adminSecurity.oidc)).toEqual(keys(en.adminSecurity.oidc));
  });
});
