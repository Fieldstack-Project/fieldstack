import dns from 'node:dns';
import http from 'node:http';
import type { LookupFunction } from 'node:net';

import type { CustomFetch } from 'openid-client' with { 'resolution-mode': 'import' };

// ── 싱글 사인온 공급자로 가는 요청의 주소 확인 (5부 F5 ③ 후속) ──────────────────
//
// https는 그대로 보낸다. http는 이 컴퓨터(늘)와, 보안 탭에서 허용했을 때의 내부망 주소로만 보낸다.
//   - 이름(.lan 등)은 풀린 IP가 모두 내부 주소일 때만 연결한다. 하나라도 공인 주소면 거절한다 (DNS로 바깥을 가리키는 우회).
//   - 확인한 IP로 바로 연결한다. 확인한 뒤 연결할 때 이름을 다시 풀지 않으므로, 그 사이에 DNS가 바뀌어도 새 IP로 가지 않는다.
//   - discovery가 알려 준 끝점(token·jwks·userinfo)도 모두 이 함수로 부르므로 같은 규칙이 걸린다.
//     브라우저가 여는 authorization 끝점은 oidc.ts가 assertAllowed로 본다.

/** insecure: 허용되지 않은 http · public_address: 내부 이름인데 공인 IP로 풀림 */
export type AddressRefusal = 'insecure' | 'public_address';

export class OidcAddressError extends Error {
  public readonly code = 'FIELDSTACK_OIDC_ADDRESS';
  public constructor(
    public readonly refusal: AddressRefusal,
    /** 막힌 주소 (길·쿼리는 뺌) */
    public readonly address: string,
  ) {
    super(`refused OIDC address (${refusal}): ${address}`);
    this.name = 'OidcAddressError';
  }
}

/** 라이브러리가 감싼 오류 안에서 찾는다 */
export function findAddressError(err: unknown): OidcAddressError | null {
  for (let e: unknown = err, i = 0; e instanceof Error && i < 5; e = e.cause, i++)
    if (e instanceof OidcAddressError) return e;
  return null;
}

/** 이름을 풀어 모두 내부 IP일 때만 돌려주는 lookup (IP로 적은 주소에는 불리지 않음) */
function checkedLookup(origin: string, allowed: (ip: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      const [first] = addresses ?? [];
      if (err || !first) return callback(err ?? new Error(`no address for ${hostname}`), '');
      if (!addresses.every((a) => allowed(a.address)))
        return callback(new OidcAddressError('public_address', origin), '');
      if (options.all) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };
}

/** http 주소를 보고, 연결할 때 쓸 lookup을 준다. 허용되지 않으면 던진다 */
async function httpLookup(url: URL, allowPrivateHttp: boolean): Promise<LookupFunction> {
  const { httpHostKind, isLoopbackHostname, isPrivateIp } = await import('@fieldstack/core');
  const kind = httpHostKind(url.hostname);
  if (kind === 'public' || (kind === 'private' && !allowPrivateHttp))
    throw new OidcAddressError('insecure', url.origin);
  // localhost는 이 컴퓨터로만 풀려야 한다
  const loopbackIp = (ip: string) => isLoopbackHostname(ip.includes(':') ? `[${ip}]` : ip);
  return checkedLookup(url.origin, kind === 'loopback' ? loopbackIp : isPrivateIp);
}

/** 서버가 직접 부르지 않는 주소(브라우저가 여는 authorization 끝점)를 같은 규칙으로 본다 */
export async function assertAllowed(value: string, allowPrivateHttp: boolean): Promise<void> {
  const url = new URL(value);
  if (url.protocol === 'https:') return;
  if (url.protocol !== 'http:') throw new OidcAddressError('insecure', url.protocol);
  const lookup = await httpLookup(url, allowPrivateHttp);
  if (url.hostname.startsWith('[') || /^[\d.]+$/.test(url.hostname)) return;
  await new Promise<void>((resolve, reject) =>
    lookup(url.hostname, { all: true }, (err) => (err ? reject(err) : resolve())),
  );
}

export function oidcFetch(allowPrivateHttp: boolean): CustomFetch {
  return async (href, { method, headers, body, redirect, signal }) => {
    const url = new URL(href);
    const request = new Request(url, {
      method,
      headers,
      body: body instanceof Uint8Array ? new Uint8Array(body) : (body ?? null),
      redirect,
      signal: signal ?? null,
    });
    if (url.protocol !== 'http:') return fetch(request);
    const lookup = await httpLookup(url, allowPrivateHttp);
    const payload = Buffer.from(await request.arrayBuffer());
    const sent: Record<string, string> = {};
    request.headers.forEach((value, name) => (sent[name] = value));
    // 요청마다 새로 연결한다 (방금 확인한 IP로만 가게). "Connection: close"로 보내면 응답 전에 끊기는 일이 있어(Windows),
    // keep-alive로 보내고 다 받은 뒤 직접 닫는다
    const agent = new http.Agent({ keepAlive: true });
    try {
      // 리디렉션은 http.request가 따라가지 않는다
      const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = http.request(url, { method, headers: sent, lookup, agent, signal: request.signal }, resolve);
        req.on('error', reject);
        req.end(payload);
      });
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk as Buffer);
      const received = new Headers();
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) received.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
      const status = res.statusCode ?? 502;
      const bodyless = status === 204 || status === 205 || status === 304;
      return new Response(bodyless ? null : Buffer.concat(chunks), { status, headers: received });
    } finally {
      agent.destroy();
    }
  };
}
