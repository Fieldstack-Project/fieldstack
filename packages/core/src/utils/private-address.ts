// ── 내부망 주소인지 (서버·화면 공용, 5부 F5 ③ 후속) ──────────────────────
//
// 싱글 사인온 공급자를 http로 쓰게 허용할 때(보안 탭 "내부망 http 공급자 허용") 어디까지 내부로 볼지 정한다.
// 이름은 모양만 본다 — 실제로 내부 IP로 풀리는지는 서버가 연결할 때마다 확인한다 (api security/oidc-fetch.ts).

import { isLoopbackHostname } from './sso-address.js';

// .ts.net: Tailscale이 기기에 붙이는 이름. 테일넷 안에서는 100.64.0.0/10이나 ULA로 풀리고, Funnel로 밖에 연 이름은
// 공인 IP로 풀려 서버가 거절한다
const PRIVATE_SUFFIXES = ['.lan', '.local', '.home.arpa', '.internal', '.ts.net'];

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.some((n) => n > 255)) return false;
  const [a = 0, b = 0] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 — Tailscale
    (a === 169 && b === 254)
  );
}

/** 사설·루프백·링크 로컬·Tailscale IP인지. IPv6는 대괄호가 있어도 없어도 된다 */
export function isPrivateIp(value: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return isPrivateIpv4(value);
  let ip: string;
  try {
    // 여러 표기(줄임·대문자·섞어 쓰기)를 한 모양으로. %eth0 같은 영역 이름은 뺀다
    ip = new URL(`http://[${value.replace(/^\[|\]$/g, '').replace(/%.*$/, '')}]`).hostname.slice(1, -1);
  } catch {
    return false;
  }
  if (ip === '::1') return true;
  // IPv4를 IPv6로 적은 것 (::ffff:a00:1 = 10.0.0.1)
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mapped) {
    const [hi, lo] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
    return isPrivateIpv4([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  const first = ip.startsWith(':') ? 0 : parseInt(ip.split(':')[0]!, 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

/** URL의 hostname이 내부 주소 모양인지: 사설·Tailscale IP, .lan·.local·.home.arpa·.internal·.ts.net, 점 없는 이름 */
export function isPrivateHostname(hostname: string): boolean {
  if (isLoopbackHostname(hostname)) return true;
  if (hostname.startsWith('[') || /^[\d.]+$/.test(hostname)) return isPrivateIp(hostname);
  const name = hostname.replace(/\.$/, '').toLowerCase();
  return name !== '' && (!name.includes('.') || PRIVATE_SUFFIXES.some((s) => name.endsWith(s)));
}

/** http를 어떻게 볼지. loopback: 늘 됨 · private: 허용을 켰을 때만 · public: 안 됨 */
export type HttpHostKind = 'loopback' | 'private' | 'public';

export function httpHostKind(hostname: string): HttpHostKind {
  if (isLoopbackHostname(hostname)) return 'loopback';
  return isPrivateHostname(hostname) ? 'private' : 'public';
}

/** "내부망 http 공급자 허용"이 있어야 쓸 수 있는 주소인지 */
export function needsPrivateHttp(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && httpHostKind(url.hostname) === 'private';
  } catch {
    return false;
  }
}
