// ── 싱글 사인온(OIDC) 공급자 칸 검사 (서버·화면 공용, 5부 F5 ③) ─────────────────
//
// 모양만 본다 (빈 칸·주소). 공급자에 실제로 물어보는 것은 서버가 저장할 때 한다.
// 네 칸을 모두 비우면 "공급자 설정을 지움"이고, 하나라도 적으면 다 채워야 한다 (Discovery URL만 선택).

import { httpHostKind } from './private-address.js';

export interface OidcForm {
  displayName: string;
  issuer: string;
  /** 비어 있으면 <발급자>/.well-known/openid-configuration */
  discoveryUrl: string;
  clientId: string;
}

export interface OidcFormIssue {
  field: keyof OidcForm | 'clientSecret';
  /**
   * insecure: 공인 주소인데 https가 아님 · private_http: 내부 주소의 http인데 허용이 꺼져 있음
   * not_discovery: Discovery 주소 모양(/.well-known/)이 아님
   */
  issue: 'required' | 'invalid' | 'insecure' | 'private_http' | 'not_discovery';
}

export type OidcFormCheck = { ok: true; form: OidcForm } | { ok: false; issues: OidcFormIssue[] };

export const MAX_OIDC_NAME_LENGTH = 60;

function urlIssue(
  value: string,
  allowPrivateHttp: boolean,
): 'invalid' | 'insecure' | 'private_http' | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'invalid';
  }
  if (url.username || url.password || url.hash) return 'invalid';
  // http는 토큰과 시크릿이 그대로 보인다 — 이 컴퓨터는 늘, 내부망은 관리자가 허용했을 때만, 공인 주소는 안 됨
  if (url.protocol === 'http:') {
    const kind = httpHostKind(url.hostname);
    if (kind === 'public') return 'insecure';
    return kind === 'loopback' || allowPrivateHttp ? null : 'private_http';
  }
  return url.protocol === 'https:' ? null : 'invalid';
}

export function isOidcFormEmpty(form: OidcForm): boolean {
  return !form.displayName && !form.issuer && !form.discoveryUrl && !form.clientId;
}

/**
 * 앞뒤 공백을 빼고 검사한다. enabled: 싱글 사인온을 켠 채로 저장하는지, hasSecret: 저장했거나 새로 적은 시크릿이 있는지,
 * allowPrivateHttp: "내부망 http 공급자 허용"
 */
export function checkOidcForm(
  input: OidcForm,
  opts: { enabled: boolean; hasSecret: boolean; allowPrivateHttp: boolean },
): OidcFormCheck {
  const form: OidcForm = {
    displayName: input.displayName.trim(),
    issuer: input.issuer.trim(),
    discoveryUrl: input.discoveryUrl.trim(),
    clientId: input.clientId.trim(),
  };
  if (isOidcFormEmpty(form) && !opts.enabled) return { ok: true, form };

  const issues: OidcFormIssue[] = [];
  if (!form.displayName) issues.push({ field: 'displayName', issue: 'required' });
  else if (form.displayName.length > MAX_OIDC_NAME_LENGTH)
    issues.push({ field: 'displayName', issue: 'invalid' });
  const issuer = form.issuer ? urlIssue(form.issuer, opts.allowPrivateHttp) : 'required';
  if (issuer) issues.push({ field: 'issuer', issue: issuer });
  if (form.discoveryUrl) {
    const issue = urlIssue(form.discoveryUrl, opts.allowPrivateHttp);
    if (issue) issues.push({ field: 'discoveryUrl', issue });
    else if (!form.discoveryUrl.includes('/.well-known/'))
      issues.push({ field: 'discoveryUrl', issue: 'not_discovery' });
  }
  if (!form.clientId) issues.push({ field: 'clientId', issue: 'required' });
  if (!opts.hasSecret) issues.push({ field: 'clientSecret', issue: 'required' });
  return issues.length > 0 ? { ok: false, issues } : { ok: true, form };
}

/** 끝의 / 만 다른 발급자는 같은 것으로 본다 (/로 끝나는 공급자와 아닌 공급자가 있어 적을 때 헷갈리기 쉬움) */
export function sameIssuer(a: string, b: string): boolean {
  const norm = (v: string) => v.replace(/\/+$/, '');
  return norm(a) === norm(b);
}
