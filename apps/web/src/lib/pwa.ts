// ── 홈 화면 설치(PWA) — 서비스 워커 등록·업데이트·로그아웃 정리 (단계 13) ────────
//
// - 운영 빌드에서만, 그리고 브라우저가 "안전한 주소"로 볼 때만 등록한다
//   (https, 또는 이 컴퓨터의 127.0.0.1·localhost). LAN 의 http://192.168.x.x 로 열면 브라우저가 서비스 워커를 막는다 —
//   휴대폰에서 설치하려면 Tailscale Serve 같은 https 주소로 연다.
// - 새 버전이 설치되면 onUpdate 로 알리고, 사용자가 "새로 고침"을 누르면 바꾼 뒤 페이지를 다시 연다.
// - 서비스 워커 캐시에는 앱 껍데기만 있다(apps/web/pwa/sw.template.js 설명). 로그아웃 때 그 밖의 캐시가 있으면 지운다.

export const SHELL_CACHE_PREFIX = "fieldstack-shell-";

let applying = false;

export function serviceWorkerSupported(): boolean {
  return typeof navigator !== "undefined" && "serviceWorker" in navigator && window.isSecureContext;
}

export function registerServiceWorker(onUpdate: (apply: () => void) => void): void {
  if (!import.meta.env.PROD || !serviceWorkerSupported()) return;

  const start = async () => {
    try {
      const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
      const offer = (worker: ServiceWorker) => {
        onUpdate(() => {
          applying = true;
          worker.postMessage({ type: "SKIP_WAITING" });
        });
      };
      // 이미 받아 둔 새 버전이 기다리는 중
      if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const worker = reg.installing;
        if (!worker) return;
        worker.addEventListener("statechange", () => {
          // 처음 설치(controller 없음)는 알리지 않는다 — 새 버전일 때만
          if (worker.state === "installed" && navigator.serviceWorker.controller) offer(worker);
        });
      });
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (applying) window.location.reload();
      });
      // 켜 둔 채로 오래 쓰는 휴대폰: 30분마다·다시 볼 때 새 버전 확인
      window.setInterval(() => void reg.update().catch(() => undefined), 30 * 60 * 1000);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") void reg.update().catch(() => undefined);
      });
    } catch {
      /* 등록 실패는 앱 사용에 영향 없음 */
    }
  };

  if (document.readyState === "complete") void start();
  else window.addEventListener("load", () => void start(), { once: true });
}

/** 로그아웃 때: 앱 껍데기 말고 남은 캐시가 있으면 지운다 (원래 없어야 함) */
export async function purgePrivateCaches(): Promise<void> {
  try {
    if (typeof caches !== "undefined") {
      for (const key of await caches.keys()) {
        if (!key.startsWith(SHELL_CACHE_PREFIX)) await caches.delete(key);
      }
    }
    navigator.serviceWorker?.controller?.postMessage({ type: "PURGE" });
  } catch {
    /* ignore */
  }
}
