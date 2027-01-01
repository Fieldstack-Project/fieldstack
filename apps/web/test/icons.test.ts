import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_ICON, isIconName, toIconName } from "@fieldstack/controls";
import { describe, expect, it } from "vitest";

// ── 아이콘 (그림 표는 packages/controls/src/icons.ts 한 곳) ───────
// 1) 화면 코드와 문구에 아이콘 대신 쓴 이모지·기호가 없는지
// 2) lucide-react 를 그 표만 부르는지 — 나중에 직접 만든 그림으로 바꿀 때 파일 하나만 고치면 되게
// 3) 적어 둔 아이콘 이름이 모두 있는 이름인지

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TABLE = "packages/controls/src/icons.ts";

function files(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!/^(node_modules|dist|public|storybook-static)$/.test(e.name)) files(full, ext, out);
    } else if (ext.test(e.name)) out.push(full);
  }
  return out;
}

const read = (file: string) => ({
  rel: path.relative(ROOT, file).split(path.sep).join("/"),
  text: fs.readFileSync(file, "utf-8"),
});
const modules = fs
  .readdirSync(path.join(ROOT, "modules"), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => path.join(ROOT, "modules", e.name));
const SCREENS = [
  path.join(ROOT, "apps/web/src"),
  path.join(ROOT, "packages/controls/src"),
  ...modules.map((m) => path.join(m, "frontend")).filter((d) => fs.existsSync(d)),
];

/** 주석은 줄 번호를 남기고 지운다 */
const code = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, "")).replace(/(^|\s)\/\/.*$/gm, "$1");

/** 이모지, 화살표, ✓ ✕ ▲ 같은 기호, ‹ › « » */
const SYMBOL = /[\p{Extended_Pictographic}\u2190-\u21ff\u2300-\u23ff\u25a0-\u27bf\u2b00-\u2bff‹›«»]/u;
/** 문구 안에서는 글의 일부인 것을 남긴다: 메뉴 길·순서의 →, 노션 화면의 ⋯, 횟수의 × */
const TEXT_SYMBOL = /[\p{Extended_Pictographic}\u2190\u2191\u2193-\u21ff\u2300-\u23ff\u25a0-\u27bf\u2b00-\u2bff‹›«»]/u;

const hits = (list: { rel: string; text: string }[], bad: (line: string) => boolean) =>
  list.flatMap((f) => f.text.split("\n").flatMap((line, i) => (bad(line) ? [`${f.rel}:${i + 1}: ${line.trim().slice(0, 80)}`] : [])));

describe("아이콘 대신 쓴 이모지·기호", () => {
  const screens = SCREENS.flatMap((d) => files(d, /\.(tsx?|css|html)$/))
    .filter((f) => !/\.test\.tsx?$/.test(f))
    .map(read)
    .map((f) => ({ ...f, text: code(f.text) }));
  const texts = SCREENS.flatMap((d) => files(d, /\.json$/)).map(read);

  it("화면 코드에 없다 — <Icon name=... /> 을 쓴다", () => {
    expect(screens.length).toBeGreaterThan(100);
    expect(hits(screens, (line) => SYMBOL.test(line) || /^\s*[+]\s*\{t\(/.test(line))).toEqual([]);
  });

  it("문구(JSON)에도 없다 — 단추의 + 와 앞뒤 화살표는 아이콘으로", () => {
    expect(texts.length).toBeGreaterThanOrEqual(8);
    const atEdge = /: "(?:[+←→‹›] |.* [←→‹›]",?\s*$)/;
    expect(hits(texts, (line) => TEXT_SYMBOL.test(line) || atEdge.test(line))).toEqual([]);
  });
});

describe("아이콘 표", () => {
  it("lucide-react 는 표 파일만 부른다", () => {
    const users = [path.join(ROOT, "apps"), path.join(ROOT, "packages"), path.join(ROOT, "modules")]
      .flatMap((d) => files(d, /\.(tsx?|mjs|css)$/))
      .map(read)
      .filter((f) => /(?:from|import|require)\s*\(?\s*["']lucide/.test(f.text))
      .map((f) => f.rel);
    expect(users).toEqual([TABLE]);
  });

  it("적어 둔 이름은 모두 표에 있다 (화면의 icon, module.json 의 icon)", () => {
    const used = [
      ...SCREENS.flatMap((d) => files(d, /\.tsx?$/))
        .filter((f) => !/\.test\.tsx?$/.test(f))
        .map(read)
        .flatMap((f) => [...code(f.text).matchAll(/\bicon(?:=|:\s*)["']([^"']+)["']/g)].map((m) => `${f.rel}: ${m[1]}`)),
      ...modules.map((m) => `${path.basename(m)}/module.json: ${(JSON.parse(fs.readFileSync(path.join(m, "module.json"), "utf-8")) as { icon?: string }).icon}`),
    ];
    expect(used.length).toBeGreaterThan(10);
    expect(used.filter((u) => !isIconName(u.slice(u.indexOf(": ") + 2)))).toEqual([]);
  });

  it("모르는 이름·예전 이모지·빈 값은 기본 아이콘", () => {
    expect(toIconName("wallet")).toBe("wallet");
    for (const old of ["📒", "", "no-such-icon", "constructor", undefined, null, 3]) expect(toIconName(old)).toBe(DEFAULT_ICON);
  });

  it("Lucide 라이선스 전문을 앱에 함께 담는다", () => {
    expect(fs.readFileSync(path.join(ROOT, "apps/web/public/licenses/Lucide-ISC.txt"), "utf-8")).toMatch(/ISC License[\s\S]*Cole Bemis/);
  });
});
