import { describe, expect, it } from "vitest";

import { PrefsSaver } from "../src/lib/prefsSaver";

interface Prefs { theme: string; currency: string }
const SAVED: Prefs = { theme: "light", currency: "KRW" };

/** 답을 손으로 주는 가짜 서버 */
function setup() {
  const server = { ...SAVED };
  const requests: { patch: Partial<Prefs>; ok: () => Promise<void>; fail: () => Promise<void> }[] = [];
  const views: Prefs[] = [];
  const errors: string[] = [];
  const flush = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };
  const saver = new PrefsSaver<Prefs, Partial<Prefs>>({
    save: (patch) =>
      new Promise((resolve, reject) => {
        requests.push({
          patch,
          ok: () => { resolve({ ...Object.assign(server, patch) }); return flush(); },
          fail: () => { reject(new Error("연결 안 됨")); return flush(); },
        });
      }),
    onChange: (v) => views.push(v),
    onFailed: (e) => errors.push(e.message),
  });
  saver.setSaved({ ...SAVED });
  return { saver, requests, views, errors, shown: () => views.at(-1), flush };
}

describe("설정 바로 저장", () => {
  it("고르면 답을 기다리지 않고 보여 주고, 저장되면 true", async () => {
    const s = setup();
    const done = s.saver.push({ theme: "dark" });
    expect(s.shown()).toEqual({ theme: "dark", currency: "KRW" });
    await s.requests[0]!.ok();
    await expect(done).resolves.toBe(true);
    expect(s.shown()).toEqual({ theme: "dark", currency: "KRW" });
    expect(s.errors).toEqual([]);
  });

  it("보내는 동안 또 바꾸면 모아서 마지막 값만 이어 보낸다", async () => {
    const s = setup();
    void s.saver.push({ theme: "dark" });
    void s.saver.push({ theme: "system" });
    const last = s.saver.push({ theme: "light", currency: "JPY" });
    expect(s.requests).toHaveLength(1);
    await s.requests[0]!.ok();
    expect(s.shown()).toEqual({ theme: "light", currency: "JPY" }); // 늦게 온 답이 고른 값을 덮지 않음
    expect(s.requests.map((r) => r.patch)).toEqual([{ theme: "dark" }, { theme: "light", currency: "JPY" }]);
    await s.requests[1]!.ok();
    await expect(last).resolves.toBe(true);
  });

  it("실패하면 그 값만 되돌리고 알린다", async () => {
    const s = setup();
    const first = s.saver.push({ theme: "dark" });
    const second = s.saver.push({ currency: "USD" });
    await s.requests[0]!.fail();
    await expect(first).resolves.toBe(false);
    expect(s.shown()).toEqual({ theme: "light", currency: "USD" });
    await s.requests[1]!.ok();
    await expect(second).resolves.toBe(true);
    expect(s.shown()).toEqual({ theme: "light", currency: "USD" });
    expect(s.errors).toEqual(["연결 안 됨"]);
  });

  it("로그아웃한 뒤에 온 답은 화면을 바꾸지 않는다", async () => {
    const s = setup();
    const done = s.saver.push({ theme: "dark" });
    s.saver.reset();
    await expect(done).resolves.toBe(false);
    const before = s.views.length;
    await s.requests[0]!.ok();
    expect(s.views).toHaveLength(before);
    expect(s.saver.ready).toBe(false);
  });
});
