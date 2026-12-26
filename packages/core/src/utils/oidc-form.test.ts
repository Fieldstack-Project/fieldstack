import { describe, expect, it } from 'vitest';

import { checkOidcForm, sameIssuer, type OidcForm } from './oidc-form.js';

const FORM: OidcForm = {
  displayName: ' 회사 계정 ',
  issuer: 'https://id.example.test/app/',
  discoveryUrl: '',
  clientId: 'fieldstack',
};
const issuesOf = (
  patch: Partial<OidcForm>,
  hasSecret = true,
  enabled = true,
  allowPrivateHttp = false,
) => {
  const r = checkOidcForm({ ...FORM, ...patch }, { enabled, hasSecret, allowPrivateHttp });
  return r.ok ? [] : r.issues.map((i) => `${i.field}:${i.issue}`);
};

describe('싱글 사인온 공급자 칸', () => {
  it('공백을 빼고 받는다. 모두 비우는 것은 꺼져 있을 때만', () => {
    const ok = checkOidcForm(FORM, { enabled: true, hasSecret: true, allowPrivateHttp: false });
    expect(ok).toEqual({ ok: true, form: { ...FORM, displayName: '회사 계정' } });
    const empty = { displayName: '', issuer: ' ', discoveryUrl: '', clientId: '' };
    expect(issuesOf(empty, false, false)).toEqual([]);
    expect(issuesOf(empty, false, true)).toEqual([
      'displayName:required',
      'issuer:required',
      'clientId:required',
      'clientSecret:required',
    ]);
  });

  it('하나라도 적었으면 꺼져 있어도 다 채워야 한다', () => {
    expect(issuesOf({ clientId: '' }, true, false)).toEqual(['clientId:required']);
    expect(issuesOf({}, false, false)).toEqual(['clientSecret:required']);
  });

  it('주소: https만, 이 컴퓨터는 http도, Discovery는 /.well-known/', () => {
    expect(issuesOf({ issuer: 'http://id.example.test' })).toEqual(['issuer:insecure']);
    expect(issuesOf({ issuer: 'http://192.168.0.5:9000' })).toEqual(['issuer:private_http']);
    expect(issuesOf({ issuer: 'http://127.0.0.1:9000' })).toEqual([]);
    expect(issuesOf({ issuer: 'id.example.test' })).toEqual(['issuer:invalid']);
    expect(issuesOf({ issuer: 'https://u:p@id.example.test' })).toEqual(['issuer:invalid']);
    expect(issuesOf({ discoveryUrl: 'https://id.example.test/app' })).toEqual([
      'discoveryUrl:not_discovery',
    ]);
    expect(
      issuesOf({ discoveryUrl: 'https://id.example.test/.well-known/openid-configuration' }),
    ).toEqual([]);
  });

  it('내부망 http 허용: 내부 주소만 풀리고 공인 주소는 그대로 https만', () => {
    const allowed = (patch: Partial<OidcForm>) => issuesOf(patch, true, true, true);
    const wellKnown = '/.well-known/openid-configuration';
    expect(allowed({ issuer: 'http://192.168.0.5:9000/application/o/fs/' })).toEqual([]);
    expect(
      allowed({ issuer: 'http://auth.lan', discoveryUrl: `http://auth.lan${wellKnown}` }),
    ).toEqual([]);
    expect(allowed({ issuer: 'http://id.example.test' })).toEqual(['issuer:insecure']);
    expect(allowed({ discoveryUrl: `http://8.8.8.8${wellKnown}` })).toEqual([
      'discoveryUrl:insecure',
    ]);
    expect(issuesOf({ discoveryUrl: `http://auth.lan${wellKnown}` })).toEqual([
      'discoveryUrl:private_http',
    ]);
  });

  it('발급자 비교는 끝의 /만 무시한다', () => {
    expect(sameIssuer('https://id.example.test/app', 'https://id.example.test/app/')).toBe(true);
    expect(sameIssuer('https://id.example.test/app', 'https://id.example.test/App')).toBe(false);
  });
});
