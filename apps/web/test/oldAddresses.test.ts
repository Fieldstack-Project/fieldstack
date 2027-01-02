import { describe, expect, it } from "vitest";

import { ADMIN_GROUPS, ADMIN_STATUS, adminSubRoute, toAdminSection } from "../src/lib/adminSections";
import { SETTINGS_TABS, settingsSubRoute, toSettingsTab } from "../src/lib/settingsTabs";
import { getPageWidth, MODULE_ROUTES } from "../src/moduleRegistry";
import { getRouteFromHash, getSubRouteFromHash } from "../src/routeConfig";

/** 주소를 열면 정리된 주소 (main.tsx 가 주소창을 이것으로 바꾼다) */
function opened(hash: string): string {
  const sub = getSubRouteFromHash(hash);
  return `#${getRouteFromHash(hash)}${sub ? `/${sub}` : ""}`;
}

describe("예전 주소도 새 화면으로", () => {
  it.each([
    ["#admin/overview", "#admin"],
    ["#admin/status", "#admin"],
    ["#admin/tunnel", "#admin/proxy"],
    ["#admin/system", "#admin/reset"],
    ["#admin/users", "#admin/users"],
    ["#admin/security", "#admin/security"],
    ["#admin/modules", "#admin/modules"],
    ["#admin/storage", "#admin/storage"],
    ["#admin/backup", "#admin/backup"],
    ["#admin/audit", "#admin/audit"],
    ["#admin/없는-메뉴", "#admin"],
    ["#admin/constructor", "#admin"],
  ])("관리자 %s → %s", (before, after) => {
    expect(opened(before)).toBe(after);
  });

  it.each([
    ["#settings", "#settings"],
    ["#settings/general", "#settings"],
    ["#settings/notifications", "#settings/notifications"],
    ["#settings/modules", "#settings/modules"],
    ["#settings/없는-탭", "#settings"],
  ])("설정 %s → %s", (before, after) => {
    expect(opened(before)).toBe(after);
  });

  it("모듈의 하위 주소는 그대로", () => {
    expect(opened("#ledger/import")).toBe("#ledger/import");
    expect(opened("#media/books")).toBe("#media/books");
  });
});

describe("메뉴·탭과 주소가 서로 맞는다", () => {
  it("관리자 메뉴의 모든 항목", () => {
    const ids = [ADMIN_STATUS, ...ADMIN_GROUPS.flatMap((g) => g.items)].map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(toAdminSection(adminSubRoute(id))).toBe(id);
  });

  it("설정 탭 모두", () => {
    for (const tab of SETTINGS_TABS) expect(toSettingsTab(settingsSubRoute(tab))).toBe(tab);
  });
});

it("본문 폭: 설정은 좁게, 미디어는 넓게, 나머지는 보통", () => {
  expect(getPageWidth("settings")).toBe("narrow");
  expect(getPageWidth("media")).toBe("wide");
  for (const route of ["home", "admin", "notifications", "marketplace", ...MODULE_ROUTES.filter((m) => m !== "media")]) {
    expect(getPageWidth(route)).toBe("normal");
  }
});
