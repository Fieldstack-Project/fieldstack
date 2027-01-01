import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Plugin, ResolvedConfig } from "vite";

// ── 서비스 워커 만들기 (단계 13) ──────────────────────────────────
// 빌드가 끝난 dist 폴더의 정적 파일 목록으로 sw.template.js 를 채워 dist/sw.js 를 쓴다.
// 새 의존성 없이 (vite-plugin-pwa·workbox 대신) — 캐시하는 것이 "빌드 파일 목록"뿐이라 직접 쓰는 편이 짧고 확인하기 쉽다.

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TEMPLATE_PATH = path.join(HERE, "sw.template.js");

/** 캐시하지 않는 빌드 파일 — 글꼴(93조각, 3MB)은 미리 받지 않고 화면이 쓰는 조각만 그때그때 받는다. 라이선스 글도 뺀다 */
function skip(rel: string): boolean {
  return rel === "sw.js" || rel.endsWith(".map") || rel.endsWith(".woff2") || rel.startsWith("licenses/") || path.basename(rel).startsWith(".");
}

/** dist 안 정적 파일 → "/assets/index-abc.js" 같은 주소 목록 (정렬) */
export function collectPrecache(distDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const rel = path.relative(distDir, full).split(path.sep).join("/");
        if (!skip(rel)) out.push(`/${rel}`);
      }
    }
  };
  walk(distDir);
  return out.sort();
}

/** 파일 내용으로 정한 버전 — 내용이 하나라도 바뀌면 새 버전 (새 sw.js → 새 캐시) */
export function versionOf(distDir: string, files: string[]): string {
  const h = crypto.createHash("sha256");
  for (const f of files) {
    h.update(f);
    h.update(fs.readFileSync(path.join(distDir, f.slice(1))));
  }
  return h.digest("hex").slice(0, 12);
}

const VERSION_LINE = 'const VERSION = "__FS_VERSION__";';
const PRECACHE_LINE = "const PRECACHE = __FS_PRECACHE__;";

export function renderServiceWorker(template: string, files: string[], version: string): string {
  if (!template.includes(VERSION_LINE) || !template.includes(PRECACHE_LINE)) {
    throw new Error(`sw.template.js 에 '${VERSION_LINE}' / '${PRECACHE_LINE}' 줄이 없습니다.`);
  }
  return template
    .replace(VERSION_LINE, `const VERSION = ${JSON.stringify(version)};`)
    .replace(PRECACHE_LINE, `const PRECACHE = ${JSON.stringify(files, null, 2)};`);
}

export function writeServiceWorker(distDir: string): { version: string; files: string[] } {
  const files = collectPrecache(distDir);
  if (!files.includes("/index.html")) throw new Error(`빌드 결과에 index.html 이 없습니다: ${distDir}`);
  const version = versionOf(distDir, files);
  const sw = renderServiceWorker(fs.readFileSync(TEMPLATE_PATH, "utf-8"), files, version);
  fs.writeFileSync(path.join(distDir, "sw.js"), sw);
  return { version, files };
}

/** vite 플러그인: 운영 빌드에서만 dist/sw.js 를 쓴다 (개발 서버에는 서비스 워커 없음) */
export function serviceWorkerPlugin(): Plugin {
  let config: ResolvedConfig | null = null;
  return {
    name: "fieldstack-service-worker",
    apply: "build",
    configResolved(resolved) {
      config = resolved;
    },
    closeBundle() {
      if (!config) return;
      const outDir = path.resolve(config.root, config.build.outDir);
      const { version, files } = writeServiceWorker(outDir);
      config.logger.info(`[pwa] sw.js 버전 ${version} — 앱 껍데기 ${files.length}개 파일만 캐시`);
    },
  };
}
