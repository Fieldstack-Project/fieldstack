import { describe, expect, it } from 'vitest';

import { EMPTY_SHA256, signRequest, uriEncode } from './sigv4';

// ── S3 요청 서명 (AWS Signature Version 4) ───────────────────────
// AWS S3 문서 "Signature calculations for the Authorization header — Example: GET Object"의 예제 값.
// (문서의 예제 키 — 실제 계정 키가 아님)

describe('SigV4 서명', () => {
  it('AWS 문서 예제(GET Object, Range)와 같은 서명을 만든다', () => {
    const headers = signRequest(
      { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
      {
        method: 'GET',
        url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
        region: 'us-east-1',
        headers: { Range: 'bytes=0-9' },
        payloadHash: EMPTY_SHA256,
        now: new Date('2013-05-24T00:00:00Z'),
      },
    );
    expect(headers['authorization']).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
    expect(headers['x-amz-date']).toBe('20130524T000000Z');
    expect(headers['host']).toBeUndefined();
  });

  it('경로 인코딩: 영문·숫자·-._~ 는 그대로, / 는 경로에서만 그대로', () => {
    expect(uriEncode('a b/c$d~e', true)).toBe('a%20b/c%24d~e');
    expect(uriEncode('a/b', false)).toBe('a%2Fb');
    expect(uriEncode('영수증', true)).toBe('%EC%98%81%EC%88%98%EC%A6%9D');
  });
});
