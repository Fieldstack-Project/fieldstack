import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SidebarModuleList } from "../src/components/SidebarModuleList";
import { DRAG_START_PX, dropGap, gapToIndex, LONG_PRESS_MS, OrderSaver, ReorderGesture, TOUCH_SLOP_PX } from "../src/lib/dragReorder";
import { moveItem } from "../src/lib/moduleOrder";

const at = (pointerType: string, y: number, pointerId = 1) => ({ pointerId, pointerType, clientX: 50, clientY: y });

function setup() {
  const log: string[] = [];
  const gesture = new ReorderGesture({
    onStart: () => log.push("start"),
    onMove: (_x, y) => log.push(`move ${y}`),
    onDrop: (_x, y) => log.push(`drop ${y}`),
    onCancel: () => log.push("cancel"),
  });
  return { log, gesture };
}

describe("사이드바 모듈 끌기 시작", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("마우스: 조금 움직이고 떼면 누른 것(이동), 정한 거리부터 끌기", () => {
    const { log, gesture } = setup();
    gesture.press(at("mouse", 100));
    gesture.move(at("mouse", 100 + DRAG_START_PX - 1));
    vi.advanceTimersByTime(LONG_PRESS_MS * 2); // 마우스는 오래 눌러도 끌기가 아님
    expect(gesture.release(at("mouse", 104))).toBe(false); // false = click 을 막지 않음 → 이동
    expect(log).toEqual([]);

    gesture.press(at("mouse", 100));
    gesture.move(at("mouse", 100 + DRAG_START_PX));
    gesture.move(at("mouse", 140));
    expect(gesture.release(at("mouse", 141))).toBe(true); // true = 이어서 오는 click 을 막음
    expect(log).toEqual(["start", "move 105", "move 140", "drop 141"]);
    expect(gesture.active).toBe(false);
  });

  it("터치: 꾹 누른 뒤에만 끌기, 먼저 움직이면 스크롤이라 끝까지 끌기가 되지 않음", () => {
    const { log, gesture } = setup();
    gesture.press(at("touch", 100));
    gesture.move(at("touch", 100 + TOUCH_SLOP_PX + 1));
    vi.advanceTimersByTime(LONG_PRESS_MS * 2);
    gesture.move(at("touch", 200));
    expect(gesture.release(at("touch", 200))).toBe(false);

    gesture.press(at("touch", 100)); // 짧게 누르기 → 이동
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(gesture.release(at("touch", 100))).toBe(false);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(log).toEqual([]);

    gesture.press(at("touch", 100));
    gesture.move(at("touch", 100 + TOUCH_SLOP_PX)); // 손떨림은 봐줌
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(gesture.dragging).toBe(true);
    gesture.move(at("touch", 160));
    expect(gesture.release(at("touch", 160))).toBe(true);
    expect(log).toEqual(["start", "move 100", "move 160", "drop 160"]);
  });

  it("그만두기: Esc 는 뗄 때 이동도 순서 변경도 하지 않고, 브라우저가 가져간 터치는 바로 끝남", () => {
    const { log, gesture } = setup();
    gesture.press(at("mouse", 100));
    gesture.move(at("mouse", 120));
    gesture.abort();
    gesture.move(at("mouse", 150));
    expect(gesture.release(at("mouse", 150))).toBe(true);
    expect(log).toEqual(["start", "move 120", "cancel"]);

    log.length = 0;
    gesture.press(at("touch", 100));
    gesture.cancel(); // 스크롤 시작 (끌기 전)
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(log).toEqual([]);
    expect(gesture.active).toBe(false);
  });

  it("다른 손가락은 무시", () => {
    const { log, gesture } = setup();
    gesture.press(at("touch", 100));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(gesture.press(at("touch", 300, 2))).toBe(false);
    gesture.move(at("touch", 310, 2));
    expect(gesture.release(at("touch", 310, 2))).toBe(false);
    expect(gesture.dragging).toBe(true);
    expect(log).toEqual(["start", "move 100"]);
  });
});

describe("놓일 자리", () => {
  // 가운데 줄은 하위 메뉴가 펼쳐져 더 높다
  const rows = [{ top: 0, bottom: 30 }, { top: 31, bottom: 131 }, { top: 132, bottom: 162 }];
  const drop = (from: number, y: number) => moveItem(["a", "b", "c"], from, gapToIndex(from, dropGap(rows, y))).join("");

  it("줄의 가운데를 넘으면 그 아래로, 목록 밖은 맨 위·맨 아래", () => {
    expect([-20, 10, 20, 80, 90, 140, 150, 400].map((y) => dropGap(rows, y))).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
    expect(drop(0, 160)).toBe("bca");
    expect(drop(0, 100)).toBe("bac");
    expect(drop(2, 5)).toBe("cab");
    expect(drop(1, 20)).toBe("abc"); // 바로 위 틈 = 제자리
    expect(drop(1, 140)).toBe("abc"); // 바로 아래 틈 = 제자리
  });
});

describe("놓으면 저장", () => {
  function saver() {
    const calls: { order: string[]; ok: (v: string) => void; fail: () => void }[] = [];
    const log: string[] = [];
    const s = new OrderSaver<string>({
      save: (order) => new Promise((resolve, reject) => { calls.push({ order, ok: resolve, fail: () => reject(new Error("offline")) }); }),
      onSaved: (r) => log.push(`saved ${r}`),
      onFailed: (order) => log.push(`back to ${order.join("")}`),
    });
    s.setSaved(["a", "b", "c"]);
    return { s, calls, log };
  }

  it("놓는 즉시 요청하고, 실패하면 마지막으로 저장된 순서로 되돌림", async () => {
    const { s, calls, log } = saver();
    const first = s.push(["b", "a", "c"]);
    expect(calls.map((c) => c.order.join(""))).toEqual(["bac"]);
    expect(s.busy).toBe(true);
    calls[0]!.ok("1");
    await first;
    const second = s.push(["c", "b", "a"]);
    calls[1]!.fail();
    await second;
    expect(log).toEqual(["saved 1", "back to bac"]);
    expect(s.busy).toBe(false);
  });

  it("저장하는 동안 또 바꾸면 마지막 것만 이어서 보내고, 앞 요청이 실패해도 되돌리지 않음", async () => {
    const { s, calls, log } = saver();
    const done = s.push(["b", "a", "c"]);
    void s.push(["b", "c", "a"]);
    void s.push(["c", "b", "a"]);
    expect(calls).toHaveLength(1);
    calls[0]!.fail();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.order).toEqual(["c", "b", "a"]);
    calls[1]!.ok("2");
    await done;
    expect(log).toEqual(["saved 2"]);
  });
});

describe("사이드바 모듈 목록", () => {
  const render = (names: string[], route = "home") =>
    renderToStaticMarkup(
      <SidebarModuleList
        modules={names.map((name) => ({ name, displayName: name, basePath: `/${name}`, enabled: true }))}
        route={route}
        subRoute=""
        moduleSubNav={{ a: [{ key: "", label: "목록" }, { key: "import", label: "가져오기" }] }}
        onOpen={() => {}}
        onReorder={() => {}}
        onNavKeyDown={() => {}}
      />,
    );

  it("아이콘이 예전 이모지이거나 없는 모듈은 기본 아이콘으로 그린다", () => {
    const one = (icon?: string) =>
      renderToStaticMarkup(
        <SidebarModuleList
          modules={[{ name: "x", displayName: "x", basePath: "/x", enabled: true, icon }]}
          route="home" subRoute="" moduleSubNav={{}} onOpen={() => {}} onReorder={() => {}} onNavKeyDown={() => {}}
        />,
      );
    expect(one("📒")).toBe(one("blocks"));
    expect(one()).toBe(one("blocks"));
    expect(one("wallet")).not.toBe(one("blocks"));
  });

  it("받은 순서 그대로 그리고, 모듈이 하나뿐이면 순서 단축키를 알리지 않음", () => {
    const html = render(["c", "a", "b"], "a");
    expect([...html.matchAll(/data-module="(\w)"/g)].map((m) => m[1])).toEqual(["c", "a", "b"]);
    expect(html.match(/aria-keyshortcuts/g)).toHaveLength(3);
    expect(html).toContain("가져오기");
    expect(html).not.toContain("data-drop");
    expect(render(["a"])).not.toContain("aria-keyshortcuts");
    expect(render([])).toContain("shell-nav-empty");
  });
});
