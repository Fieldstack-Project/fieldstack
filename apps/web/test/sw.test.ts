import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { collectPrecache, writeServiceWorker } from "../pwa/sw-build";

// ── 서비스 워커 캐시 시험 (단계 13) ────────────────────────────────
// 실제로 만든 dist/sw.js 를 가짜 브라우저(CacheStorage·fetch)에서 돌려,
// 로그인·API·영수증·금융 데이터 요청을 지나 보낸 뒤에도 캐시에는 빌드 파일(앱 껍데기)만 있는지 본다.

const ORIGIN = "https://fieldstack.example.ts.net";

interface FakeResponse {
  url: string;
  status: number;
  body: string;
}

class FakeCache {
  public readonly entries = new Map<string, FakeResponse>();
  public puts = 0;
  public constructor(private readonly net: (url: string) => Promise<FakeResponse>) {}
  public async addAll(reqs: { url: string }[]): Promise<void> {
    for (const r of reqs) {
      const res = await this.net(r.url);
      this.entries.set(new URL(r.url, ORIGIN).pathname, res);
    }
  }
  public async put(req: { url: string } | string, res: FakeResponse): Promise<void> {
    this.puts += 1;
    this.entries.set(new URL(typeof req === "string" ? req : req.url, ORIGIN).pathname, res);
  }
  public async match(req: { url: string } | string): Promise<FakeResponse | undefined> {
    return this.entries.get(new URL(typeof req === "string" ? req : req.url, ORIGIN).pathname);
  }
}

class FakeCacheStorage {
  public readonly store = new Map<string, FakeCache>();
  public constructor(private readonly net: (url: string) => Promise<FakeResponse>) {}
  public async open(name: string): Promise<FakeCache> {
    if (!this.store.has(name)) this.store.set(name, new FakeCache(this.net));
    return this.store.get(name)!;
  }
  public async keys(): Promise<string[]> {
    return [...this.store.keys()];
  }
  public async delete(name: string): Promise<boolean> {
    return this.store.delete(name);
  }
  public async match(req: { url: string } | string): Promise<FakeResponse | undefined> {
    for (const c of this.store.values()) {
      const hit = await c.match(req);
      if (hit) return hit;
    }
    return undefined;
  }
}

type Listener = (event: Record<string, unknown>) => void;

function loadWorker(swCode: string, opts: { online: () => boolean }) {
  const listeners = new Map<string, Listener[]>();
  const network: string[] = [];
  const net = async (url: string): Promise<FakeResponse> => {
    const full = new URL(url, ORIGIN).toString();
    network.push(full);
    if (!opts.online()) throw new TypeError("Failed to fetch");
    return { url: full, status: 200, body: `server:${new URL(full).pathname}` };
  };
  const caches = new FakeCacheStorage(net);
  let skipped = 0;
  let claimed = 0;
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, fn: Listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    skipWaiting: () => {
      skipped += 1;
    },
    clients: { claim: async () => { claimed += 1; } },
  };
  class FakeRequest {
    public readonly url: string;
    public constructor(url: string) {
      this.url = new URL(url, ORIGIN).toString();
    }
  }
  const sandbox = {
    self,
    caches,
    fetch: (req: { url: string }) => net(req.url),
    Request: FakeRequest,
    Response: { error: () => ({ url: "", status: 0, body: "network-error" }) },
    URL,
    Set,
    Promise,
  };
  vm.runInNewContext(swCode, sandbox, { filename: "sw.js" });

  const dispatch = async (type: string, extra: Record<string, unknown> = {}) => {
    const waits: Promise<unknown>[] = [];
    let responded: Promise<FakeResponse> | null = null;
    const event = {
      ...extra,
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      respondWith: (p: Promise<FakeResponse>) => {
        responded = p;
      },
    };
    for (const fn of listeners.get(type) ?? []) fn(event);
    await Promise.all(waits);
    return responded as Promise<FakeResponse> | null;
  };

  const request = (pathname: string, init: { mode?: string; method?: string; auth?: boolean; origin?: string } = {}) => {
    const headers = new Headers();
    if (init.auth) headers.set("Authorization", "Bearer fake-token");
    return {
      url: new URL(pathname, init.origin ?? ORIGIN).toString(),
      method: init.method ?? "GET",
      mode: init.mode ?? "cors",
      headers,
    };
  };

  return { caches, network, dispatch, request, stats: () => ({ skipped, claimed }) };
}

let dist: string;
let built: { version: string; files: string[] };

beforeAll(() => {
  dist = fs.mkdtempSync(path.join(os.tmpdir(), "fs-sw-"));
  const files: Record<string, string> = {
    "index.html": "<!doctype html><div id=app></div>",
    "assets/index-abc123.js": "console.log('app')",
    "assets/index-abc123.css": "body{}",
    "assets/LedgerView-def456.js": "export {}",
    "assets/index-abc123.js.map": "{}",
    "assets/PretendardVariable.subset.0-abc.woff2": "font",
    "licenses/Pretendard-OFL.txt": "OFL",
    "manifest.webmanifest": "{}",
    "icons/icon-192.png": "png",
    "icons/icon.svg": "<svg/>",
    ".DS_Store": "x",
  };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dist, rel)), { recursive: true });
    fs.writeFileSync(path.join(dist, rel), body);
  }
  built = writeServiceWorker(dist);
});

afterAll(() => {
  fs.rmSync(dist, { recursive: true, force: true });
});

describe("서비스 워커 — 앱 껍데기만 캐시", () => {
  it("미리 캐시 목록은 빌드 정적 파일뿐 (sw.js·.map·글꼴·라이선스·숨김 파일 제외)", () => {
    expect(built.files).toEqual([
      "/assets/LedgerView-def456.js",
      "/assets/index-abc123.css",
      "/assets/index-abc123.js",
      "/icons/icon-192.png",
      "/icons/icon.svg",
      "/index.html",
      "/manifest.webmanifest",
    ]);
    expect(collectPrecache(dist)).toEqual(built.files);
    expect(built.version).toMatch(/^[0-9a-f]{12}$/);
  });

  it("로그인·API·영수증·금융 데이터 요청을 지나 보내도 캐시는 그대로, 실행 중 put 0번", async () => {
    let online = true;
    const sw = loadWorker(fs.readFileSync(path.join(dist, "sw.js"), "utf-8"), { online: () => online });
    // 예전 버전 캐시와 다른 캐시가 이미 있다고 치면 활성화 때 지워져야 함
    await (await sw.caches.open("fieldstack-shell-old")).put("/index.html", { url: "", status: 200, body: "old" });
    await (await sw.caches.open("some-other-cache")).put("/core/notifications", { url: "", status: 200, body: "secret" });

    await sw.dispatch("install");
    await sw.dispatch("activate");
    expect(await sw.caches.keys()).toEqual([`fieldstack-shell-${built.version}`]);
    expect(sw.stats().claimed).toBe(1);
    expect(sw.stats().skipped).toBe(0); // 새 버전은 기다림 (사용자가 새로 고침을 눌러야)

    const sensitive = [
      sw.request("/auth/login", { method: "POST" }),
      sw.request("/auth/refresh", { method: "POST" }),
      sw.request("/core/users/me/settings", { auth: true }),
      sw.request("/core/notifications"),
      sw.request("/api/ledger/entries?year=2026&month=12", { auth: true }),
      sw.request("/api/ledger/entries/abc/receipt", { auth: true }),
      sw.request("/api/subscription/summary"),
      sw.request("/admin/backups/fieldstack-backup.tar.gz/download", { auth: true }),
      sw.request("/admin/system/status"),
      sw.request("/setup/status"),
      sw.request("/health"),
      sw.request("/s/shared-token", { mode: "navigate" }),
      sw.request("/assets/index-abc123.js", { auth: true }),
      sw.request("/anything.js", { origin: "https://cdn.example.com" }),
    ];
    for (const req of sensitive) {
      const responded = await sw.dispatch("fetch", { request: req });
      expect(responded, `${req.method} ${req.url} 은 서비스 워커가 손대지 않아야 함`).toBeNull();
    }

    // 정적 파일: 캐시에서
    const asset = await sw.dispatch("fetch", { request: sw.request("/assets/index-abc123.js") });
    expect((await asset!).body).toBe("server:/assets/index-abc123.js");

    // 페이지: 네트워크 먼저 — 응답은 캐시에 넣지 않음
    const page = await sw.dispatch("fetch", { request: sw.request("/", { mode: "navigate" }) });
    expect((await page!).body).toBe("server:/");

    // 서버에 닿지 않으면 빈 앱 껍데기(index.html)
    online = false;
    const offline = await sw.dispatch("fetch", { request: sw.request("/#ledger", { mode: "navigate" }) });
    expect((await offline!).body).toBe("server:/index.html");

    // 결과: 캐시 하나, 내용은 미리 캐시 목록과 정확히 같음, 실행 중 put 없음
    const keys = await sw.caches.keys();
    expect(keys).toHaveLength(1);
    const shell = sw.caches.store.get(keys[0]!)!;
    expect([...shell.entries.keys()].sort()).toEqual(built.files);
    expect(shell.puts).toBe(0);
    for (const k of shell.entries.keys()) {
      expect(k).not.toMatch(/^\/(auth|core|admin|api|setup|health|s)(\/|$)/);
    }
  });

  it("로그아웃 정리(PURGE)는 앱 껍데기 말고 모두 지움 · 새로 고침(SKIP_WAITING)으로 새 버전 적용", async () => {
    const sw = loadWorker(fs.readFileSync(path.join(dist, "sw.js"), "utf-8"), { online: () => true });
    await sw.dispatch("install");
    await (await sw.caches.open("leftover")).put("/api/ledger/entries", { url: "", status: 200, body: "x" });
    await sw.dispatch("message", { data: { type: "PURGE" } });
    expect(await sw.caches.keys()).toEqual([`fieldstack-shell-${built.version}`]);
    await sw.dispatch("message", { data: { type: "SKIP_WAITING" } });
    expect(sw.stats().skipped).toBe(1);
  });

  it("파일 내용이 바뀌면 버전이 바뀜 (→ 새 sw.js → 브라우저가 새 버전 설치)", () => {
    fs.writeFileSync(path.join(dist, "assets", "index-abc123.js"), "console.log('app v2')");
    const next = writeServiceWorker(dist);
    expect(next.version).not.toBe(built.version);
    expect(fs.readFileSync(path.join(dist, "sw.js"), "utf-8")).toContain(`"${next.version}"`);
  });
});
