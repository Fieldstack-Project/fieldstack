import type { IconName } from "@fieldstack/controls";

// ── 관리자 메뉴 ───────────────────────────────────────────────────
// 사이드바의 관리자 메뉴와 주소(#admin/<id>)가 함께 쓰는 단일 소스. 상태는 맨 위에 따로 두고 주소는 그냥 #admin.

export type AdminSection =
  | "status"
  | "users"
  | "invites"
  | "security"
  | "modules"
  | "integrations"
  | "storage"
  | "proxy"
  | "backup"
  | "audit"
  | "reset";

interface AdminMenuItem {
  id: AdminSection;
  icon: IconName;
}

/** 이름은 admin.sections.<id>, 묶음 이름은 admin.groups.<id> */
export const ADMIN_STATUS: AdminMenuItem = { id: "status", icon: "activity" };
export const ADMIN_GROUPS: { id: "users" | "settings" | "maintenance"; items: AdminMenuItem[] }[] = [
  {
    id: "users",
    items: [
      { id: "users", icon: "users" },
      { id: "invites", icon: "link" },
    ],
  },
  {
    id: "settings",
    items: [
      { id: "security", icon: "lock-keyhole" },
      { id: "modules", icon: "blocks" },
      { id: "integrations", icon: "plug" },
      { id: "storage", icon: "hard-drive" },
      { id: "proxy", icon: "waypoints" },
    ],
  },
  {
    id: "maintenance",
    items: [
      { id: "backup", icon: "database-backup" },
      { id: "audit", icon: "scroll-text" },
      { id: "reset", icon: "rotate-ccw" },
    ],
  },
];

const SECTIONS: readonly AdminSection[] = ["status", ...ADMIN_GROUPS.flatMap((g) => g.items.map((i) => i.id))];

/** 이름이 바뀐 예전 주소 (#admin/tunnel 등 — 즐겨찾기와 이미 받은 알림의 링크) */
const OLD_SECTIONS: Record<string, AdminSection> = {
  overview: "status",
  tunnel: "proxy",
  system: "reset",
};

/** 주소의 하위 경로 → 화면. 비었거나 모르는 것이면 상태 */
export function toAdminSection(subRoute: string): AdminSection {
  const id = subRoute.split("/")[0] ?? "";
  return SECTIONS.find((s) => s === id) ?? (Object.hasOwn(OLD_SECTIONS, id) ? OLD_SECTIONS[id]! : "status");
}

/** 화면 → 주소의 하위 경로 */
export function adminSubRoute(section: AdminSection): string {
  return section === "status" ? "" : section;
}
