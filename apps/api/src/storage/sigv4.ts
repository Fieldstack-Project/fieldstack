import crypto from 'node:crypto';

// ── AWS Signature Version 4 (S3 호환 저장소 요청 서명) ──────────────
//
// S3 SDK(@aws-sdk/client-s3 약 3MB + 의존성 수십 개) 대신, 쓰는 요청(PUT·GET·HEAD·DELETE 객체)에 필요한
// 서명만 직접 만든다. 규칙: AWS 문서 "Signature Version 4 — Authorization header"
// (canonical request → string to sign → HMAC 키 사슬). 시험은 AWS 문서의 예제 값(sigv4.test.ts)과 MinIO로 확인.
// 서명 계산 과정의 값(키·서명)은 로그나 오류에 넣지 않는다.

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface SignInput {
  method: string;
  url: URL;
  region: string;
  service?: string;
  /** 서명에 넣을 헤더 (host·x-amz-date·x-amz-content-sha256은 자동) */
  headers?: Record<string, string>;
  /** 본문의 SHA-256 hex (없으면 빈 본문) */
  payloadHash?: string;
  now?: Date;
}

export const EMPTY_SHA256 = crypto.createHash('sha256').update('').digest('hex');

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

/** RFC 3986 방식 인코딩 (S3는 경로의 '/'를 그대로 둠) */
export function uriEncode(value: string, keepSlash: boolean): string {
  let out = '';
  for (const ch of value) {
    if (/[A-Za-z0-9\-._~]/.test(ch) || (keepSlash && ch === '/')) {
      out += ch;
    } else {
      for (const b of Buffer.from(ch, 'utf8')) out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

function amzDate(d: Date): string {
  return d.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

/** 서명한 헤더 묶음 (fetch에 그대로 넣음 — host는 fetch가 URL에서 같은 값으로 보냄) */
export function signRequest(creds: SigV4Credentials, input: SignInput): Record<string, string> {
  const service = input.service ?? 's3';
  const now = input.now ?? new Date();
  const stamp = amzDate(now);
  const day = stamp.slice(0, 8);
  const payloadHash = input.payloadHash ?? EMPTY_SHA256;

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ');
  headers['host'] = input.url.host;
  headers['x-amz-content-sha256'] = payloadHash;
  headers['x-amz-date'] = stamp;

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = names.join(';');

  // 경로는 이미 인코딩된 형태(URL.pathname)를 그대로 쓴다 — 호출하는 쪽이 uriEncode로 만든 경로
  const canonicalUri = input.url.pathname || '/';
  const query = [...input.url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k, false), uriEncode(v, false)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonicalRequest = [input.method.toUpperCase(), canonicalUri, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${input.region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmac(`AWS4${creds.secretAccessKey}`, day);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const out: Record<string, string> = {};
  for (const n of names) if (n !== 'host') out[n] = headers[n]!;
  out['authorization'] = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}
