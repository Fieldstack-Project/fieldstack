import { apiFetch } from "./apiFetch";
import type { CurrencyCode, Language } from "./displayPrefs";

// ── 개인 설정 API (/core/users/me/settings) ─────────────────────────

export type ThemeSetting = "light" | "dark" | "system";
export type ThemeName = "fieldstack" | "high-contrast";
export type StartupRoute = "home" | "marketplace";

export interface ServerPrefs {
  language: Language;
  timezone: string | null;
  currency: CurrencyCode | null;
  /** 모드 (라이트·다크·시스템 따르기) */
  theme: ThemeSetting | null;
  /** 테마 이름. null=기본(fieldstack) */
  themeName: ThemeName | null;
  startupRoute: StartupRoute | null;
  /** 내가 정한 모듈 순서. null=기본 순서. 목록(/core/modules/me)은 서버가 이 순서로 준다 */
  moduleOrder: string[] | null;
  /** 언어를 누가 정했는지: null=아직(첫 로그인 때 브라우저 언어로 맞춤), auto=맞춤, user=본인이 고름 */
  languageSource?: "auto" | "user" | null;
  saved: boolean;
}

export type PrefsPatch = Partial<Omit<ServerPrefs, "saved" | "languageSource">>;

interface Envelope<T> {
  success: boolean;
  data?: T;
  error?: string;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  const json = (await res.json()) as Envelope<T>;
  if (!res.ok || !json.success || json.data === undefined) {
    throw new Error(json.error ?? `HTTP ${res.status}`);
  }
  return json.data;
}

export function fetchPrefs(): Promise<ServerPrefs> {
  return call<ServerPrefs>("/core/users/me/settings");
}

export function savePrefs(patch: PrefsPatch): Promise<ServerPrefs> {
  return call<ServerPrefs>("/core/users/me/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

/**
 * 첫 로그인 언어 맞추기: 서버가 아직 아무도 언어를 정하지 않았을 때만 이 브라우저 언어(목록 → Accept-Language →
 * 서버 기본값)로 한 번 정한다. 본인이 고른 언어는 바꾸지 않는다.
 */
export function detectLanguage(candidates: string[]): Promise<ServerPrefs> {
  return call<ServerPrefs>("/core/users/me/settings/detect-language", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ candidates: candidates.slice(0, 20) }),
  });
}

/** 이 기기에 남은 예전 값(테마·첫 화면)을 한 번 서버로 옮긴다 */
export function migrateLocalPrefs(local: { theme?: string; startupRoute?: string }): Promise<{ prefs: ServerPrefs; migrated: string[] }> {
  return call<{ prefs: ServerPrefs; migrated: string[] }>("/core/users/me/settings/migrate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(local),
  });
}

/** 자주 쓰는 시간대 (브라우저가 전체 목록을 주면 그것도 붙임) */
export function timezoneOptions(current: string | null): string[] {
  const common = [
    "Asia/Seoul",
    "Asia/Tokyo",
    "Asia/Shanghai",
    "Asia/Singapore",
    "Europe/London",
    "Europe/Berlin",
    "America/New_York",
    "America/Los_Angeles",
    "Australia/Sydney",
    "UTC",
  ];
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  let all: string[] = [];
  try {
    all = intl.supportedValuesOf?.("timeZone") ?? [];
  } catch {
    all = [];
  }
  const list = [...common, ...all.filter((z) => !common.includes(z))];
  if (current && !list.includes(current)) list.unshift(current);
  return list;
}
