// ── 싱글 사인온(OIDC) 돌아올 주소 (서버·화면 공용, 5부 F5 ③) ──────────────────
//
// 공급자에는 돌아올 주소(redirect URI)를 글자 그대로 등록해야 한다. 어느 주소를 쓸지는 패스키와 같은 순서로 정한다:
//   1. 보안 탭의 "허용된 오리진"
//   2. APP_URL·ALLOWED_ORIGINS
//   3. 둘 다 없으면 지금 연 주소
// 패스키와 다른 점: http·IP 주소도 된다 (받아 줄지는 공급자가 정함). 1·2로 정했어도 서버 컴퓨터(localhost·127.0.0.1)는 늘 된다.

import { isLocalhostName } from './passkey-address.js';

export const OIDC_CALLBACK_PATH = '/auth/oidc/callback';

/** other_address: 정해 둔 주소가 아닌 곳으로 열었음 */
export type SsoAddressIssue = 'other_address' | 'invalid';

export type SsoAddress = { ok: true; origin: string } | { ok: false; issue: SsoAddressIssue };

function parseOrigin(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** 이 컴퓨터 자신을 가리키는 이름·IP인지 */
export function isLoopbackHostname(hostname: string): boolean {
  return isLocalhostName(hostname) || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/** 정해 둔 주소들. 비어 있으면 지금 연 주소를 쓴다 */
export function ssoOrigins(
  saved: readonly string[],
  serverUrls: readonly (string | null | undefined)[],
): string[] {
  const pick = (urls: readonly (string | null | undefined)[]) => [
    ...new Set(urls.flatMap((u) => (u ? (parseOrigin(u)?.origin ?? []) : []))),
  ];
  const chosen = pick(saved);
  return chosen.length > 0 ? chosen : pick(serverUrls);
}

/** 지금 연 주소(origin)에서 싱글 사인온을 시작할 수 있는지 */
export function checkSsoAddress(origin: string, origins: readonly string[]): SsoAddress {
  const url = parseOrigin(origin);
  if (!url) return { ok: false, issue: 'invalid' };
  if (origins.length === 0 || origins.includes(url.origin) || isLoopbackHostname(url.hostname))
    return { ok: true, origin: url.origin };
  return { ok: false, issue: 'other_address' };
}

/** 관리자가 공급자에 등록할 돌아올 주소 목록 (지금 연 주소에서도 되면 그것까지) */
export function ssoRedirectUris(origins: readonly string[], currentOrigin: string): string[] {
  const current = checkSsoAddress(currentOrigin, origins);
  const all = new Set([...origins, ...(current.ok ? [current.origin] : [])]);
  return [...all].map((origin) => `${origin}${OIDC_CALLBACK_PATH}`);
}
