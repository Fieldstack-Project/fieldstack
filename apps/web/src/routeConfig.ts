import type { RouteKey } from "./components/AppShell";
import { adminSubRoute, toAdminPlace } from "./lib/adminSections";
import { settingsSubRoute, toSettingsTab } from "./lib/settingsTabs";
import { MODULE_ROUTES } from "./moduleRegistry";

// 코어 라우트 목록 (앱 shell 없이 전체 화면으로 렌더되는 것 제외)
export const CORE_ROUTES = [
  "login",
  "forgot-password",
  "invite",
  "home",
  "marketplace",
  "admin",
  "change-password",
  "notifications",
  "settings",
] as const;

const AUTHENTICATED_APP_ROUTES = ["home", "marketplace", "admin", "notifications", "settings"] as const;

// 인증 후 접근 가능한 모든 앱 라우트(코어 + 모듈)의 단일 소스.
// 로그인 전 딥링크 저장/복귀 여부 판단에서 재사용한다.
export const APP_ROUTES: string[] = [...AUTHENTICATED_APP_ROUTES, ...MODULE_ROUTES];

// "#ledger/import" 같은 해시에서 베이스 라우트("ledger")만 추출한다.
function getBaseHashRoute(rawHash: string): string {
  const hash = rawHash.replace("#", "");
  return hash.split("/")[0] ?? hash;
}

/** 해시에서 베이스 라우트만 추출 ("ledger/import" → "ledger") */
export function getRouteFromHash(rawHash: string): RouteKey {
  const base = getBaseHashRoute(rawHash);
  if ((CORE_ROUTES as readonly string[]).includes(base)) return base as RouteKey;
  if (MODULE_ROUTES.includes(base)) return base as RouteKey;
  return "login";
}

/** 로그인한 채 화면이 없는 주소("/"·"#login"·모르는 주소)로 오면 홈 주소로 바꾼다 — 로그인 화면을 다시 보이지 않게 */
export function signedInHash(rawHash: string, signedIn: boolean): string {
  return signedIn && getRouteFromHash(rawHash) === "login" ? "#home" : rawHash;
}

/**
 * 앱을 열 때의 첫 라우트. 로그인이 남아 있으면("로그인 상태 유지") 화면을 정하지 않은 주소("/"·"#login")는 홈으로 연다.
 */
export function getInitialRoute(rawHash: string, signedIn: boolean): RouteKey {
  return getRouteFromHash(signedInHash(rawHash, signedIn));
}

/**
 * 해시에서 서브 라우트만 추출 ("ledger/import" → "import", "ledger" → "").
 * 관리자·설정은 예전 주소나 모르는 주소를 지금 주소로 바꿔 준다 ("admin/tunnel" → "proxy", "admin/overview" → "", "admin/invites" → "users/invites").
 */
export function getSubRouteFromHash(rawHash: string): string {
  const hash = rawHash.replace("#", "");
  const parts = hash.split("/");
  const sub = parts.length > 1 ? parts.slice(1).join("/") : "";
  if (parts[0] === "admin") {
    const { section, part } = toAdminPlace(sub);
    return adminSubRoute(section, part);
  }
  if (parts[0] === "settings") return settingsSubRoute(toSettingsTab(sub));
  return sub;
}

// 딥 링크: 비인증 상태에서 진입한 app route 반환 (모듈 라우트 포함)
export function getDeepLinkTarget(rawHash: string): RouteKey | null {
  const base = getBaseHashRoute(rawHash);
  return APP_ROUTES.includes(base) ? (base as RouteKey) : null;
}

// 비인증 상태에서 redirectAfterLogin으로 보관 가능한 라우트인지 판별.
export function canStoreRedirectTarget(route: RouteKey): boolean {
  return APP_ROUTES.includes(route);
}
