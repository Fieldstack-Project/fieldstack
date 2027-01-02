import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createHarness, type Harness, type Server } from '../test-support/runtime-harness';

// 요청 본문: 긴 글(미디어 후기 5만 자)은 받고, 너무 크거나 깨진 본문은 500이 아니라 4xx 로 답한다.

let h: Harness;
let s: Server;

beforeEach(async () => {
  h = await createHarness();
  s = await h.start();
});

afterEach(async () => {
  await h.cleanup();
});

async function post(body: string): Promise<{ status: number; body: { code?: string; error?: unknown } }> {
  // 없는 설치 API — 본문을 읽은 뒤 404 가 나오면 받아들인 것
  const res = await fetch(`${s.url}/api/none`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  return { status: res.status, body: (await res.json()) as { code?: string; error?: unknown } };
}

describe('요청 본문', () => {
  it('한글 5만 자 후기(약 150KB)를 받는다', async () => {
    expect((await post(JSON.stringify({ body: '가'.repeat(50_000) }))).status).toBe(404);
  });

  it('너무 큰 본문은 413, 깨진 JSON 은 400 — 이유를 알 수 있는 글로', async () => {
    const big = await post(JSON.stringify({ body: 'a'.repeat(1_100_000) }));
    expect(big.status).toBe(413);
    expect(big.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', error: '보낸 내용이 너무 큽니다.' });
    const broken = await post('{"body":');
    expect(broken.status).toBe(400);
    expect(broken.body).toMatchObject({ code: 'BAD_REQUEST', error: '요청을 읽지 못했습니다.' });
  });
});
