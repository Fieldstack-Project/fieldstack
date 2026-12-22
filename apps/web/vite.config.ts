import path from "path";
import { fileURLToPath } from "url";

import { defineConfig } from "vite";

import { serviceWorkerPlugin } from "./pwa/sw-build";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// modules/ 하위 파일들은 apps/web/node_modules에 접근할 수 없어
// Vite가 @fieldstack/* 패키지를 찾지 못한다.
// alias로 각 export 경로를 명시한다.
// 주의: 서브패스(controls/styles)를 베이스(controls)보다 먼저 선언해야
//       prefix 매칭 순서가 올바르게 동작한다.
// 모노레포 내부 패키지는 dist 대신 src를 직접 참조한다.
// Vite는 TypeScript를 네이티브로 처리하므로 빌드 단계가 불필요하고,
// 소스 변경이 즉시 HMR에 반영되며 dist 캐싱 문제가 발생하지 않는다.
const PACKAGES = path.resolve(__dirname, "../../packages");

// ── 개발 서버 주소 ────────────────────────────────────────────
// 기본은 이 컴퓨터에서만 접속(127.0.0.1). API와 같은 환경변수를 쓴다.
//   FIELDSTACK_HOST=0.0.0.0            → LAN의 다른 기기에서도 접속 (방화벽 확인)
//   FIELDSTACK_HOST=<Tailscale IP>      → 그 주소에서만 접속
//   FIELDSTACK_ALLOWED_HOSTS=a.example,b.example → IP가 아닌 이름(예: Tailscale MagicDNS)으로 열 때 허용할 이름
// 개발 서버는 환경변수만 읽는다 (데이터 루트의 설정 파일은 API만 읽음).
const HOST = process.env["FIELDSTACK_HOST"]?.trim() || "127.0.0.1";
const ALLOWED_HOSTS = (process.env["FIELDSTACK_ALLOWED_HOSTS"] ?? "")
  .split(",")
  .map((h) => h.trim())
  .filter((h) => h.length > 0);
const API_PORT = process.env["PORT"]?.trim() || "3000";

// API로 넘길 주소: API가 모든 주소(0.0.0.0·::)나 루프백에서 들으면 127.0.0.1, 특정 주소면 그 주소.
// (localhost는 ::1로 풀려 IPv4에서만 듣는 API에 닿지 않을 수 있어 쓰지 않는다.)
function apiHost(host: string): string {
  if (host === "0.0.0.0" || host === "::" || host === "localhost" || host.startsWith("127.")) {
    return "127.0.0.1";
  }
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
const API_TARGET = `http://${apiHost(HOST)}:${API_PORT}`;

export default defineConfig({
  // 운영 빌드: dist/sw.js (앱 껍데기만 캐시하는 서비스 워커) — pwa/sw-build.ts
  plugins: [serviceWorkerPlugin()],
  resolve: {
    alias: {
      "@fieldstack/controls/styles": path.join(PACKAGES, "controls/src/styles/index.css"),
      "@fieldstack/controls": path.join(PACKAGES, "controls/src/index.ts"),
      "@fieldstack/core/browser": path.join(PACKAGES, "core/src/browser.ts"),
    },
  },
  server: {
    host: HOST,
    ...(ALLOWED_HOSTS.length > 0 ? { allowedHosts: ALLOWED_HOSTS } : {}),
    proxy: {
      "/setup": API_TARGET,
      "/core": API_TARGET,
      "/auth": API_TARGET,
      "/admin": API_TARGET,
      "/api": API_TARGET,
      "/health": API_TARGET,
    },
  },
});
