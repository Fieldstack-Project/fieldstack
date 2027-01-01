import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { afterEach, describe, expect, it, vi } from "vitest";

import { parseLook, resolveMode } from "../src/lib/theme";

// ── 테마 × 모드 ───────────────────────────────────────────────────

const INIT = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/theme-init.js"), "utf-8");

/** 가짜 브라우저: <html> 속성·저장소·기기 다크 설정 */
function fakeBrowser(stored: Record<string, string>, systemDark: boolean) {
  const attrs: Record<string, string> = {};
  const listeners: (() => void)[] = [];
  const state = { dark: systemDark };
  const store = { ...stored };
  return {
    attrs,
    store,
    setSystemDark(next: boolean) {
      state.dark = next;
      listeners.forEach((fn) => fn());
    },
    globals: {
      document: { documentElement: { setAttribute: (k: string, v: string) => void (attrs[k] = v) } },
      localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => void (store[k] = v) },
      matchMedia: () => ({
        get matches() {
          return state.dark;
        },
        addEventListener: (_: string, fn: () => void) => void listeners.push(fn),
      }),
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("테마 × 모드", () => {
  it("첫 화면 스크립트(theme-init.js)와 앱(theme.ts)의 규칙이 같다", () => {
    for (const mode of [null, "light", "dark", "system", "neon"]) {
      for (const name of [null, "fieldstack", "high-contrast", "neon"]) {
        for (const systemDark of [true, false]) {
          const stored: Record<string, string> = {};
          if (mode) stored["fs_theme"] = mode;
          if (name) stored["fs_theme_name"] = name;
          const b = fakeBrowser(stored, systemDark);
          vm.runInNewContext(INIT, b.globals);
          const look = parseLook(mode, name);
          expect(b.attrs).toEqual({ "data-theme": look.themeName, "data-mode": resolveMode(look.theme, systemDark) });
        }
      }
    }
  });

  it("저장소를 못 써도 기본값으로 뜬다", () => {
    const b = fakeBrowser({}, false);
    const blocked = { getItem: () => { throw new Error("막힘"); } };
    vm.runInNewContext(INIT, { ...b.globals, localStorage: blocked });
    expect(b.attrs).toEqual({ "data-theme": "fieldstack", "data-mode": "light" });
  });

  it("시스템 따르기일 때만 기기 설정이 바뀌면 따라 바뀐다, 고른 값은 이 기기에 남긴다", async () => {
    const b = fakeBrowser({}, false);
    vi.stubGlobal("document", b.globals.document);
    vi.stubGlobal("localStorage", b.globals.localStorage);
    vi.stubGlobal("window", b.globals);
    const { applyLook } = await import("../src/lib/theme");

    applyLook({ theme: "system", themeName: "high-contrast" });
    expect(b.attrs).toEqual({ "data-theme": "high-contrast", "data-mode": "light" });
    b.setSystemDark(true);
    expect(b.attrs["data-mode"]).toBe("dark");

    applyLook({ theme: "light", themeName: "fieldstack" });
    expect(b.attrs).toEqual({ "data-theme": "fieldstack", "data-mode": "light" });
    b.setSystemDark(false);
    b.setSystemDark(true);
    expect(b.attrs["data-mode"]).toBe("light");
    expect(b.store).toMatchObject({ fs_theme: "light", fs_theme_name: "fieldstack" });
  });
});
