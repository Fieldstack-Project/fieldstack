import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// ── 디자인 값 (styles/global.css) ─────────────────────────────────
// 1) 네 색 묶음(기본·고대비 × 라이트·다크)에서 글자와 바탕의 대비가 기준을 넘는지
// 2) 화면·모듈·공용 부품이 없는 이름을 쓰거나 색을 직접 적지 않는지

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const GLOBAL = path.join(ROOT, "apps/web/src/styles/global.css");
const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const global = withoutComments(fs.readFileSync(GLOBAL, "utf-8"));

type Vars = Record<string, string>;

function block(selector: string): Vars {
  const start = global.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`global.css 에 '${selector}' 묶음이 없습니다.`);
  const body = global.slice(global.indexOf("{", start) + 1, global.indexOf("\n}", start));
  return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

const base = block(":root");
const dark = block('[data-mode="dark"]');
const hc = block('[data-theme="high-contrast"]');
const hcDark = block('[data-theme="high-contrast"][data-mode="dark"]');

// 브라우저가 겹쳐 쓰는 순서 그대로
const LOOKS: { name: string; vars: Vars; text: number }[] = [
  { name: "fieldstack 라이트", vars: base, text: 4.5 },
  { name: "fieldstack 다크", vars: { ...base, ...dark }, text: 4.5 },
  { name: "고대비 라이트", vars: { ...base, ...hc }, text: 7 },
  { name: "고대비 다크", vars: { ...base, ...dark, ...hc, ...hcDark }, text: 7 },
];

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

function contrast(vars: Vars, fg: string, bg: string): number {
  const [a, b] = [fg, bg].map((name) => {
    const v = vars[name];
    if (!v || !/^#[0-9a-f]{6}$/i.test(v)) throw new Error(`${name} 은 #rrggbb 여야 합니다: ${v}`);
    return luminance(v);
  });
  return (Math.max(a!, b!) + 0.05) / (Math.min(a!, b!) + 0.05);
}

const SURFACES = ["--bg", "--bg-surface", "--bg-elevated", "--bg-hover", "--bg-overlay"];
const TEXTS = ["--text", "--text-muted", "--accent", "--ok", "--warn", "--err", "--info"];
const TINTS = ["--accent", "--ok", "--warn", "--err", "--info"];

const TEXT_PAIRS: [string, string][] = [
  ...TEXTS.flatMap((t) => SURFACES.map((s): [string, string] => [t, s])),
  // 옅은 상태 바탕 위: 그 상태의 글자, 그리고 보통 글자·보조 글자
  ...TINTS.flatMap((t) => [t, "--text", "--text-muted"].map((f): [string, string] => [f, `${t}-subtle`])),
  ["--on-accent", "--accent-solid"],
  ["--on-accent", "--accent-solid-hover"],
  ["--on-err", "--err-solid"],
  ["--on-tooltip", "--bg-tooltip"],
];

// 글자가 아닌 것(초점 표시·채운 면)은 3 이상이면 된다 (WCAG 1.4.11)
const SHAPE_PAIRS: [string, string][] = ["--bg", "--bg-surface", "--bg-overlay"].flatMap((s): [string, string][] => [
  ["--focus-ring", s],
  ...(s === "--bg-overlay" ? [] : ([["--accent-solid", s]] as [string, string][])),
]);

describe("글자 대비", () => {
  for (const look of LOOKS) {
    it(`${look.name}: 글자 ${look.text} 이상, 초점·채운 면 3 이상`, () => {
      const low = [
        ...TEXT_PAIRS.map((p) => [...p, look.text] as const),
        ...SHAPE_PAIRS.map((p) => [...p, 3] as const),
      ]
        .map(([fg, bg, min]) => ({ pair: `${fg} / ${bg}`, ratio: contrast(look.vars, fg, bg), min }))
        .filter((r) => r.ratio < r.min)
        .map((r) => `${r.pair} = ${r.ratio.toFixed(2)} (기준 ${r.min})`);
      expect(low).toEqual([]);
    });
  }

  it("고대비는 누르는 것의 테두리도 7 이상", () => {
    for (const look of LOOKS.slice(2)) {
      expect(contrast(look.vars, "--border-strong", "--bg-surface")).toBeGreaterThanOrEqual(7);
    }
  });

  it("네 색 묶음이 같은 색 이름을 갖는다 (하나만 빠지면 다른 묶음의 색이 새어 나옴)", () => {
    const colors = (v: Vars) => Object.keys(v).filter((k) => k !== "--chevron").sort();
    expect(colors(hc)).toEqual(colors(dark));
    expect(colors(hcDark)).toEqual(colors(dark));
    for (const k of colors(dark)) expect(base).toHaveProperty(k);
  });
});

// ── 이름을 바르게 쓰는지 ─────────────────────────────────────────

function sources(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "dist") sources(full, out);
    } else if (/\.(css|tsx?)$/.test(e.name)) out.push(full);
  }
  return out;
}

const FILES = [
  ...sources(path.join(ROOT, "apps/web/src")),
  ...sources(path.join(ROOT, "packages/controls/src")),
  ...fs
    .readdirSync(path.join(ROOT, "modules"), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(ROOT, "modules", e.name, "frontend")))
    .flatMap((e) => sources(path.join(ROOT, "modules", e.name, "frontend"))),
].map((file) => ({ rel: path.relative(ROOT, file).split(path.sep).join("/"), text: withoutComments(fs.readFileSync(file, "utf-8")) }));

describe("디자인 값 쓰기", () => {
  it("쓰는 변수는 모두 있다", () => {
    const defined = new Set(FILES.flatMap((f) => [...f.text.matchAll(/["']?(--[a-z0-9-]+)["']?\s*:/g)].map((m) => m[1]!)));
    const missing = FILES.flatMap((f) =>
      [...f.text.matchAll(/var\((--[a-z0-9-]+)/g)].filter((m) => !defined.has(m[1]!)).map((m) => `${f.rel}: ${m[1]}`),
    );
    expect([...new Set(missing)]).toEqual([]);
  });

  it("예전 이름(--primary·--accent-hover·--text-faint)은 쓰지 않는다 — 저장소 밖 모듈용으로만 남김", () => {
    const old = FILES.filter((f) => /var\(--(primary|accent-hover|text-faint)\b/.test(f.text)).map((f) => f.rel);
    expect(old).toEqual([]);
  });

  it("CSS 에 색을 직접 적지 않는다 (global.css 의 값 묶음만)", () => {
    const ALLOWED: Record<string, string[]> = {
      // 어두운 막 위의 글자라 어느 테마에서나 흰색
      "packages/controls/src/styles/spinner.css": ["#fff"],
    };
    const raw = FILES.filter((f) => f.rel.endsWith(".css") && !f.rel.endsWith("styles/global.css")).flatMap((f) =>
      [...f.text.matchAll(/#[0-9a-f]{3,8}\b(?=[^{}]*[;}])|(?:rgba?|hsla?)\(/gi)]
        .map((m) => m[0])
        .filter((c) => !(ALLOWED[f.rel] ?? []).includes(c))
        .map((c) => `${f.rel}: ${c}`),
    );
    expect(raw).toEqual([]);
  });

  it("고정폭 글꼴은 --font-mono 로만 (그냥 monospace 는 윈도우에서 \\ 를 ₩ 로 보여 줌)", () => {
    const bad = FILES.filter((f) => !f.rel.endsWith("styles/global.css") && /font(-family|Family)?["']?:[^;,]*\bmonospace\b/.test(f.text));
    expect(bad.map((f) => f.rel)).toEqual([]);
  });
});
