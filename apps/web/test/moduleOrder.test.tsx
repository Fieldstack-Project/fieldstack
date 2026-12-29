import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ModuleOrderList } from "../src/components/ModuleOrderList";
import { moveItem, sameOrder, sortByOrder } from "../src/lib/moduleOrder";

const mods = (...names: string[]) => names.map((name) => ({ name }));

describe("모듈 순서 바꾸기 (저장 전 화면)", () => {
  it("끌어서 놓은 자리로 옮기고, 끝에서 더 옮기면 그대로", () => {
    expect(moveItem(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(moveItem(["a", "b", "c"], 2, 3)).toEqual(["a", "b", "c"]);
  });

  it("순서에 없는 모듈은 맨 아래, 없는 이름은 무시, 원래대로 돌리면 바뀐 것이 아님", () => {
    const base = mods("ledger", "media", "subscription");
    expect(sortByOrder(base, ["gone", "subscription"]).map((m) => m.name)).toEqual(["subscription", "ledger", "media"]);
    expect(sortByOrder(base, null)).toEqual(base);
    expect(sameOrder(sortByOrder(base, ["ledger", "media", "subscription"]), base)).toBe(true);
    expect(sameOrder(sortByOrder(base, ["media"]), base)).toBe(false);
  });

  it("맨 위의 ▲와 맨 아래의 ▼만 꺼져 있다", () => {
    const html = renderToStaticMarkup(
      <ModuleOrderList items={["a", "b", "c"].map((name) => ({ name, label: name }))} onChange={() => {}} />,
    );
    const disabled = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]).filter((b) => /\sdisabled/.test(b));
    expect(disabled.map((b) => [/data-module="(\w)"/.exec(b)?.[1], /data-dir="(\w+)"/.exec(b)?.[1]])).toEqual([["a", "up"], ["c", "down"]]);
    expect(html.match(/draggable="true"/g)).toHaveLength(3);
  });
});
