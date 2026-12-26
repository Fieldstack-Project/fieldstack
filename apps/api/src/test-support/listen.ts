import type http from 'node:http';

// ── 시험 서버를 127.0.0.1의 빈 포트에 ──────────────────────────────
// Windows는 동적 포트가 1024부터일 수 있어(netsh int ipv4 show dynamicport tcp) listen(0)이
// fetch가 막는 포트(6000, 6665 등 — WHATWG "bad port")를 받을 수 있다. 그러면 fetch가 "bad port"로 실패하므로 다시 고른다.

const FETCH_BLOCKED = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113,
  115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554,
  556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665,
  6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function listenLocal(server: http.Server): Promise<number> {
  // 시험은 서버와 클라이언트가 한 프로세스라, 기본값(5초)보다 오래 바쁘면(무거운 모듈 읽기 등) 서버가 쉬던 연결을 닫고
  // fetch가 그 연결을 다시 써서 ECONNRESET으로 실패한다. 넉넉히 늘린다.
  server.keepAliveTimeout = 60_000;
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    if (!FETCH_BLOCKED.has(port)) return port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  throw new Error('fetch로 쓸 수 있는 빈 포트를 찾지 못했습니다');
}
