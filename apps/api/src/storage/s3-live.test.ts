import { describe, expect, it } from 'vitest';

import { S3Driver, StorageNotFoundError, StorageUnavailableError } from './drivers';

// ── 실제 S3 호환 서버로 확인 (선택) ──────────────────────────────
// 환경변수가 있을 때만 돈다 (없으면 건너뜀). 예: 로컬 Docker의 S3 호환 서버를 127.0.0.1에만 띄우고 가짜 키로
//   TEST_S3_ENDPOINT=http://127.0.0.1:19011 TEST_S3_BUCKET=fs-step11 TEST_S3_ACCESS_KEY=… TEST_S3_SECRET_KEY=…
// 실제 클라우드 버킷에 돌리지 마세요 (시험 파일을 쓰고 지움).

const env = process.env;
const ready = Boolean(env['TEST_S3_ENDPOINT'] && env['TEST_S3_BUCKET'] && env['TEST_S3_ACCESS_KEY'] && env['TEST_S3_SECRET_KEY']);

function driver(over: { bucket?: string; secret?: string; endpoint?: string; prefix?: string } = {}): S3Driver {
  return new S3Driver(
    {
      endpoint: over.endpoint ?? env['TEST_S3_ENDPOINT']!,
      region: env['TEST_S3_REGION'] ?? 'us-east-1',
      bucket: over.bucket ?? env['TEST_S3_BUCKET']!,
      pathStyle: true,
      prefix: over.prefix ?? 'fieldstack-live-test/',
    },
    { accessKeyId: env['TEST_S3_ACCESS_KEY']!, secretAccessKey: over.secret ?? env['TEST_S3_SECRET_KEY']! },
    { timeoutMs: 5000 },
  );
}

describe.skipIf(!ready)('S3 호환 서버 (실제)', () => {
  it('쓰기·확인·읽기·지우기·시험', async () => {
    const d = driver();
    const key = 'ledger/receipts/live-test_1.jpg';
    const body = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
    await d.put(key, body, 'image/jpeg');
    expect(await d.stat(key)).toEqual({ size: body.length });
    expect((await d.get(key)).equals(body)).toBe(true);
    await d.remove(key);
    expect(await d.stat(key)).toBeNull();
    await expect(d.get(key)).rejects.toBeInstanceOf(StorageNotFoundError);
    await d.remove(key); // 없어도 오류 아님
    expect((await d.check()).map((s) => s.ok)).toEqual([true, true, true]);
  });

  it('틀린 비밀 키 → 인증 오류 (키는 메시지에 없음)', async () => {
    const wrong = 'wrong-secret-value-000000';
    const err = await driver({ secret: wrong }).put('x/y.txt', Buffer.from('a')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect((err as StorageUnavailableError).code).toBe('STORAGE_AUTH');
    expect((err as Error).message).not.toContain(wrong);
    expect((err as Error).message).not.toContain(env['TEST_S3_SECRET_KEY']!);
  });

  it('없는 버킷 → 버킷 없음', async () => {
    const err = await driver({ bucket: 'fieldstack-no-such-bucket-11' }).put('x/y.txt', Buffer.from('a')).catch((e: unknown) => e);
    expect((err as StorageUnavailableError).code).toBe('STORAGE_BUCKET_MISSING');
  });

  it('닿지 않는 주소 → 연결 실패', async () => {
    const err = await driver({ endpoint: 'http://127.0.0.1:9' }).get('x/y.txt').catch((e: unknown) => e);
    expect((err as StorageUnavailableError).code).toMatch(/STORAGE_(NETWORK|TIMEOUT)/);
  });
});
