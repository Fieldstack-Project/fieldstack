// ── 패스키를 쓸 수 있는 주소인지 (서버·화면 공용, 5부 F5 ②) ──────────────────
//
// 패스키는 등록한 주소의 이름(RP ID)에 묶인다. 셀프호스트라 주소가 여러 가지여서 규칙을 한 곳에 둔다.
// 먼저 보는 것부터:
//   1. 관리자가 보안 탭에 적은 값 (RP ID·허용된 오리진)
//   2. ALLOWED_ORIGINS·APP_URL 가운데 패스키에 쓸 수 있는 주소(https + 이름, 또는 localhost)
//   3. 둘 다 없으면 지금 연 주소 (서버가 요청 Host와 같은지 한 번 더 확인)
// 1·2로 주소를 정했어도 서버 컴퓨터의 localhost는 늘 된다. http(localhost 말고)·IP 주소에서는 브라우저가 패스키를 막는다.

/** insecure: http인데 localhost가 아님 · ip_address: IP라 RP ID로 못 씀 · other_address: 정해 둔 공개 주소가 아님 */
export type PasskeyAddressIssue = 'insecure' | 'ip_address' | 'other_address' | 'invalid';

export type PasskeyAddress =
  { ok: true; rpId: string; origin: string } | { ok: false; issue: PasskeyAddressIssue };

function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** localhost 이름 (127.0.0.1은 IP라 아님) */
export function isLocalhostName(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost');
}

function isIpHostname(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

/** 주소 하나만 보고 판단 (공개 주소와 비교하지 않음) */
function checkAlone(value: string): PasskeyAddress {
  const url = parseHttpUrl(value);
  if (!url || url.hostname === '') return { ok: false, issue: 'invalid' };
  // IP가 먼저: http://127.0.0.1은 안전한 주소로 치지만 IP라서 안 되고, 고칠 방법(이름으로 열기)도 이쪽이 맞다
  if (isIpHostname(url.hostname)) return { ok: false, issue: 'ip_address' };
  if (url.protocol !== 'https:' && !isLocalhostName(url.hostname))
    return { ok: false, issue: 'insecure' };
  return { ok: true, rpId: url.hostname, origin: url.origin };
}

/** 서버 설정(ALLOWED_ORIGINS·APP_URL)에 적은 주소 가운데 패스키에 쓸 수 있는 것만 (나머지는 정해 두지 않은 것으로 봄) */
export function passkeyDefaultOrigins(urls: readonly (string | null | undefined)[]): string[] {
  const origins = new Set<string>();
  for (const url of urls) {
    const checked = url ? checkAlone(url) : null;
    if (checked?.ok) origins.add(checked.origin);
  }
  return [...origins];
}

/** 패스키를 쓸 주소. 보안 탭에 저장한 값과, 거기에 서버 설정까지 따진 규칙이 같은 모양이다 */
export interface PasskeySite {
  /** 도메인 이름. 비어 있으면 연 주소의 호스트 이름 전체 */
  rpId: string;
  /** 허용된 오리진. 비어 있으면 RP ID와 같은 이름의 주소 (RP ID도 비어 있으면 어느 주소든) */
  origins: string[];
}

/** 호스트가 RP ID와 같거나 그 하위 도메인인지. 한 마디 이름(com, nas)은 브라우저가 하위 도메인에 쓰지 못하게 한다 */
function hostWithin(hostname: string, rpId: string): boolean {
  return hostname === rpId || (rpId.includes('.') && hostname.endsWith(`.${rpId}`));
}

/** 보안 탭 값이 먼저, 비어 있으면 서버 설정의 주소. RP ID만 적었으면 그 도메인에 드는 주소만 쓴다 */
export function resolvePasskeySite(saved: PasskeySite, defaultOrigins: readonly string[]): PasskeySite {
  if (saved.origins.length > 0) return saved;
  const fits = (origin: string) => !saved.rpId || hostWithin(new URL(origin).hostname, saved.rpId);
  return { rpId: saved.rpId, origins: defaultOrigins.filter(fits) };
}

/**
 * 지금 연 주소(origin)에서 패스키를 쓸 수 있는지.
 * @param site resolvePasskeySite()의 결과
 */
export function checkPasskeyAddress(origin: string, site: PasskeySite): PasskeyAddress {
  const checked = checkAlone(origin);
  if (!site.rpId && site.origins.length === 0) return checked;
  if (checked.ok) {
    if (site.origins.includes(checked.origin))
      return { ...checked, rpId: site.rpId || checked.rpId };
    if (site.origins.length === 0 && checked.rpId === site.rpId) return checked;
    if (isLocalhostName(checked.rpId)) return checked;
  }
  // 주소를 정해 두었으면 http·IP로 연 경우에도 "그 주소로 여세요"가 맞는 안내다
  return { ok: false, issue: 'other_address' };
}

/** 이 RP ID로 등록한 패스키를 지금 규칙에서 쓸 수 있는지 */
export function passkeyRpIdUsable(rpId: string, site: PasskeySite): boolean {
  if (isLocalhostName(rpId)) return true;
  if (site.rpId) return rpId === site.rpId;
  return site.origins.length === 0 || site.origins.some((o) => new URL(o).hostname === rpId);
}

// ── 보안 탭에 적은 값 검사 ──────────────────────────────────────────

export const MAX_PASSKEY_ORIGINS = 20;

/** outside_rp_id: 호스트가 RP ID와 같지도 하위 도메인이지도 않음 */
export type PasskeySiteIssue =
  | { field: 'rpId'; issue: 'scheme' | 'port' | 'ip_address' | 'invalid'; value: string }
  | {
      field: 'origins';
      issue: 'invalid' | 'insecure' | 'ip_address' | 'path' | 'outside_rp_id' | 'too_many';
      value: string;
    };

export type PasskeySiteCheck =
  { ok: true; site: PasskeySite } | { ok: false; issues: PasskeySiteIssue[] };

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

function parseRpId(value: string): { rpId: string } | { issue: 'scheme' | 'port' | 'ip_address' | 'invalid' } {
  if (value.includes('://')) return { issue: 'scheme' };
  if (/^\[?[0-9a-f]*:[0-9a-f:.]*:[0-9a-f:.]*\]?$/i.test(value)) return { issue: 'ip_address' };
  if (/^[^:/]+:\d+$/.test(value)) return { issue: 'port' };
  if (/[\s/\\:@?#%]/.test(value)) return { issue: 'invalid' };
  // 한글 도메인은 브라우저가 쓰는 모양(xn--…)으로, 대문자는 소문자로
  const hostname = parseHttpUrl(`https://${value}`)?.hostname ?? '';
  if (isIpHostname(hostname)) return { issue: 'ip_address' };
  return HOSTNAME.test(hostname) ? { rpId: hostname } : { issue: 'invalid' };
}

/** 적은 값을 검사하고 저장할 모양으로 다듬는다 (앞뒤 공백·빈 줄·겹친 줄 빼기, 소문자). 둘 다 비어 있어도 된다 */
export function checkPasskeySite(input: PasskeySite): PasskeySiteCheck {
  const issues: PasskeySiteIssue[] = [];
  const rawRpId = input.rpId.trim();
  let rpId = '';
  if (rawRpId) {
    const parsed = parseRpId(rawRpId);
    if ('issue' in parsed) issues.push({ field: 'rpId', issue: parsed.issue, value: rawRpId });
    else rpId = parsed.rpId;
  }

  const origins = new Set<string>();
  for (const value of input.origins.map((o) => o.trim()).filter(Boolean)) {
    const fail = (issue: Extract<PasskeySiteIssue, { field: 'origins' }>['issue']) =>
      issues.push({ field: 'origins', issue, value });
    const checked = checkAlone(value);
    if (!checked.ok) {
      fail(checked.issue === 'other_address' ? 'invalid' : checked.issue);
      continue;
    }
    const url = new URL(value);
    if (url.username || url.password || !HOSTNAME.test(url.hostname)) fail('invalid');
    else if (url.pathname !== '/' || url.search || url.hash) fail('path');
    else if (rpId && !hostWithin(url.hostname, rpId)) fail('outside_rp_id');
    else origins.add(url.origin);
  }
  if (origins.size > MAX_PASSKEY_ORIGINS)
    issues.push({ field: 'origins', issue: 'too_many', value: String(origins.size) });

  return issues.length > 0 ? { ok: false, issues } : { ok: true, site: { rpId, origins: [...origins] } };
}
