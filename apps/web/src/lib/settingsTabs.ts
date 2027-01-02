// ── 설정 화면의 탭 ─────────────────────────────────────────────────
// 주소는 #settings/<탭>, 첫 탭(일반)은 그냥 #settings. 이름은 settings.tabs.<탭>

export const SETTINGS_TABS = ["general", "account", "modules", "notifications", "about"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/** 주소의 하위 경로 → 탭. 비었거나 모르는 것이면 일반 */
export function toSettingsTab(subRoute: string): SettingsTab {
  const id = subRoute.split("/")[0];
  return SETTINGS_TABS.find((t) => t === id) ?? "general";
}

/** 탭 → 주소의 하위 경로 */
export function settingsSubRoute(tab: SettingsTab): string {
  return tab === "general" ? "" : tab;
}
