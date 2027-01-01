import type { ThemeName, ThemeSetting } from "./userPrefs";

// ── 테마 × 모드 ───────────────────────────────────────────────────
// 테마(fieldstack·high-contrast)와 모드(light·dark·system)는 따로 고른다. 화면에는 <html> 의 두 속성으로 알린다.
//   data-theme = 테마 이름, data-mode = 지금 보이는 모드(light·dark). 색 값은 styles/global.css 의 네 묶음.
// "시스템 따르기"는 여기서 light·dark 로 풀고, 기기 설정이 바뀌면 다시 맞춘다 (CSS 에 다크 색을 두 번 적지 않게).
// 원본은 서버 개인 설정(theme=모드, themeName=테마)이고 localStorage 는 마지막으로 본 값 — public/theme-init.js 가
// 화면이 그려지기 전에 같은 규칙으로 먼저 붙인다.

export interface Look {
  /** 모드 (예전부터 쓰던 이름 그대로 — 서버의 theme 칸) */
  theme: ThemeSetting;
  themeName: ThemeName;
}

export const THEME_NAMES: readonly ThemeName[] = ["fieldstack", "high-contrast"];

const MODE_KEY = "fs_theme";
const NAME_KEY = "fs_theme_name";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/** 고른 모드 → 실제로 보일 모드 */
export function resolveMode(setting: ThemeSetting, systemDark: boolean): "light" | "dark" {
  if (setting === "system") return systemDark ? "dark" : "light";
  return setting;
}

export function parseLook(mode: string | null, name: string | null): Look {
  return {
    theme: mode === "light" || mode === "dark" ? mode : "system",
    themeName: THEME_NAMES.find((n) => n === name) ?? "fieldstack",
  };
}

export function loadLook(): Look {
  try {
    return parseLook(localStorage.getItem(MODE_KEY), localStorage.getItem(NAME_KEY));
  } catch {
    return parseLook(null, null);
  }
}

let current: Look | null = null;
let watching = false;

function paint(look: Look): void {
  const root = document.documentElement;
  root.setAttribute("data-theme", look.themeName);
  root.setAttribute("data-mode", resolveMode(look.theme, window.matchMedia(DARK_QUERY).matches));
}

export function applyLook(look: Look): void {
  current = look;
  paint(look);
  if (!watching) {
    watching = true;
    window.matchMedia(DARK_QUERY).addEventListener("change", () => {
      if (current) paint(current);
    });
  }
  try {
    localStorage.setItem(MODE_KEY, look.theme);
    localStorage.setItem(NAME_KEY, look.themeName);
  } catch {
    /* ignore */
  }
}
