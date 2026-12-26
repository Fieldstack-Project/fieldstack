// ── 패스키를 쓸 수 있는 주소인지 (서버·화면 공용, 5부 F5 ②) ──────────────────
//
// 패스키는 등록한 주소의 호스트 이름(RP ID)에 묶인다. 셀프호스트라 주소가 여러 가지여서 규칙을 한 곳에 둔다.
//   - PUBLIC_URL이 패스키에 쓸 수 있는 주소(https + 이름, 또는 localhost)면: 그 주소만 + 서버 컴퓨터의 localhost
//   - PUBLIC_URL이 없거나 쓸 수 없는 주소면: 지금 연 주소 (서버가 요청 Host와 같은지 한 번 더 확인)
//   - http(localhost 말고)·IP 주소에서는 브라우저가 패스키를 막는다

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

/** PUBLIC_URL이 패스키에 쓸 수 있는 주소면 그 origin, 아니면 null (정해 두지 않은 것으로 봄) */
export function passkeyPublicOrigin(publicUrl: string | null | undefined): string | null {
  if (!publicUrl) return null;
  const checked = checkAlone(publicUrl);
  return checked.ok ? checked.origin : null;
}

/**
 * 지금 연 주소(origin)에서 패스키를 쓸 수 있는지.
 * @param publicOrigin passkeyPublicOrigin()의 결과 (없으면 null)
 */
export function checkPasskeyAddress(origin: string, publicOrigin: string | null): PasskeyAddress {
  const checked = checkAlone(origin);
  if (!publicOrigin) return checked;
  if (checked.ok && (checked.origin === publicOrigin || isLocalhostName(checked.rpId)))
    return checked;
  // 정해 둔 공개 주소가 있으면 http·IP로 연 경우에도 "그 주소로 여세요"가 맞는 안내다
  return { ok: false, issue: 'other_address' };
}
