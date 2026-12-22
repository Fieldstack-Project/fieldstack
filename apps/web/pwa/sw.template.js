/* Fieldstack 서비스 워커 (단계 13) — 빌드 때 vite.config.ts 가 __FS_VERSION__·__FS_PRECACHE__ 를 채워 dist/sw.js 로 쓴다.
 *
 * 지키는 것
 *   - 캐시에는 빌드에 들어간 정적 파일(앱 껍데기: index.html·JS·CSS·아이콘·manifest)만 넣는다. 목록은 빌드 때 정해진다.
 *   - 실행 중에 cache.put 을 하지 않는다 → 로그인 응답·API 응답·영수증·금융 데이터가 캐시에 들어갈 길이 없다.
 *   - API 경로(/auth /core /admin /api /setup /health /s/)·Authorization 헤더 요청·다른 주소는 손대지 않는다(브라우저가 그냥 보냄).
 *   - 페이지 열기(navigate)는 항상 네트워크 먼저. 서버에 닿지 않을 때만 캐시한 index.html(빈 껍데기)을 보여 준다.
 *   - 새 버전: 새 sw.js 가 설치되면 기다리고, 화면의 "새로 고침"(SKIP_WAITING) 또는 모든 탭을 닫았다 열면 바뀐다.
 *     바뀔 때 예전 캐시는 모두 지운다.
 *   - 로그아웃: 화면이 PURGE 를 보내면 앱 껍데기 말고는 모든 캐시를 지운다(원래 없어야 하지만 한 번 더).
 */
/* eslint-disable no-restricted-globals */
const VERSION = "__FS_VERSION__";
const PRECACHE = __FS_PRECACHE__;
const CACHE_PREFIX = "fieldstack-shell-";
const CACHE = CACHE_PREFIX + VERSION;
const NAV_FALLBACK = "/index.html";
const PRECACHE_SET = new Set(PRECACHE);
const API_PREFIXES = ["/auth", "/core", "/admin", "/api", "/setup", "/health", "/s"];

function isApiPath(pathname) {
  return API_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + "/"));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      // HTTP 캐시를 거치지 않고 새로 받는다 (예전 파일이 섞이지 않게)
      cache.addAll(PRECACHE.map((url) => new Request(url, { cache: "reload", credentials: "same-origin" }))),
    ),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // 이 버전의 앱 껍데기 말고는 전부 지운다 (예전 버전·그 밖의 캐시)
      for (const key of await caches.keys()) {
        if (key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const type = event.data && event.data.type;
  if (type === "SKIP_WAITING") {
    self.skipWaiting();
  } else if (type === "PURGE") {
    event.waitUntil(
      (async () => {
        for (const key of await caches.keys()) {
          if (key !== CACHE) await caches.delete(key);
        }
      })(),
    );
  } else if (type === "VERSION" && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: VERSION, cache: CACHE, files: PRECACHE.length });
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isApiPath(url.pathname)) return;
  if (req.headers.has("authorization")) return;

  if (req.mode === "navigate") {
    // 페이지: 네트워크 먼저 (응답은 캐시에 넣지 않음). 닿지 않으면 빈 앱 껍데기.
    event.respondWith(
      fetch(req).catch(() =>
        caches.open(CACHE).then((cache) => cache.match(NAV_FALLBACK)).then((res) => res || Response.error()),
      ),
    );
    return;
  }

  if (PRECACHE_SET.has(url.pathname)) {
    // 빌드에 들어간 정적 파일: 캐시 먼저 (이름에 해시가 있어 내용이 바뀌면 이름도 바뀜)
    event.respondWith(
      caches.open(CACHE).then((cache) => cache.match(url.pathname)).then((res) => res || fetch(req)),
    );
  }
  // 그 밖(모듈이 직접 부르는 파일 등)은 손대지 않는다
});
