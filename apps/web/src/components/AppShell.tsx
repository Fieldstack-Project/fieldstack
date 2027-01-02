import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from 'react-i18next';

import { Drawer, Icon, Menu, Tooltip, useToast, type IconName } from "@fieldstack/controls";

import "../styles/shell.css";

import { adminSubRoute, toAdminSection } from "../lib/adminSections";
import { apiFetch } from "../lib/apiFetch";
import { OrderSaver } from "../lib/dragReorder";
import { sortByOrder } from "../lib/moduleOrder";
import { useMediaQuery } from "../lib/useMediaQuery";
import { savePrefs, type ServerPrefs } from "../lib/userPrefs";
import type { ModuleSubRoute, PageWidth } from "../moduleRegistry";
import { AdminNav } from "./AdminNav";
import { moveNavFocus, NavItem, NavTip } from "./NavItem";
import { SidebarModuleList, type SidebarModule } from "./SidebarModuleList";

// 코어 라우트 + 설치된 모듈 이름도 RouteKey에 포함 (가계부: "ledger" 등)
export type CoreRouteKey = "login" | "forgot-password" | "invite" | "home" | "marketplace" | "admin" | "change-password" | "notifications" | "settings";
export type RouteKey = CoreRouteKey | string;

interface AppShellProps {
  route: RouteKey;
  /** 현재 모듈 내 서브 라우트 ("" = 기본, "import" 등) */
  subRoute?: string;
  /** 모듈명 → 서브 라우트 목록 매핑 */
  moduleSubNav?: Record<string, ModuleSubRoute[]>;
  /** 값이 바뀌면 모듈 목록을 다시 받는다 (모듈 순서를 저장한 뒤) */
  modulesRevision?: number;
  /** 사이드바에서 끌어 바꾼 모듈 순서를 저장한 뒤 */
  onModuleOrderSaved?: (next: ServerPrefs) => void;
  isAdmin: boolean;
  currentUser: { email: string } | null;
  /** 가입할 때 적은 이름 (없으면 이메일을 보여 줌) */
  displayName?: string | null;
  notice: string;
  /** 안 읽은 알림 수 (알림함 메뉴·휴대폰 상단 종 표시) */
  unreadCount?: number;
  /** 새 버전 알림 띠 (서비스 워커가 새 앱 껍데기를 받았을 때) */
  updateBanner?: ReactNode;
  /** 본문 폭 (설정은 좁게, 미디어는 넓게) */
  pageWidth?: PageWidth;
  onNavigate: (route: RouteKey, subRoute?: string) => void;
  /** 관리자 메뉴의 "앱으로 돌아가기" */
  onLeaveAdmin: () => void;
  onLogout: () => void;
  children: ReactNode;
}

/** 휴대폰: 메뉴는 서랍으로. 그보다 조금 넓은 화면에서는 사이드바를 접은 채로 시작한다 */
const PHONE = "(max-width: 767px)";
const MEDIUM = "(min-width: 768px) and (max-width: 1023px)";
const COLLAPSED_KEY = "fs_sidebar_collapsed";

export function AppShell({
  route,
  subRoute = "",
  moduleSubNav = {},
  modulesRevision = 0,
  onModuleOrderSaved,
  isAdmin,
  currentUser,
  displayName = null,
  notice,
  unreadCount = 0,
  updateBanner,
  pageWidth = "normal",
  onNavigate,
  onLeaveAdmin,
  onLogout,
  children,
}: AppShellProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [sidebarModules, setSidebarModules] = useState<SidebarModule[]>([]);

  const isPhone = useMediaQuery(PHONE);
  const isMedium = useMediaQuery(MEDIUM);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  // 넓은 화면에서 접었는지는 이 브라우저가 기억한다. 중간 폭에서 펼친 것은 기억하지 않는다
  const [savedCollapsed, setSavedCollapsed] = useState(() => {
    try { return localStorage.getItem(COLLAPSED_KEY) === "true"; } catch { return false; }
  });
  const [openedInMedium, setOpenedInMedium] = useState(false);
  const isCollapsed = !isPhone && (isMedium ? !openedInMedium : savedCollapsed);

  const toggleCollapsed = () => {
    if (isMedium) {
      setOpenedInMedium((prev) => !prev);
      return;
    }
    const next = !savedCollapsed;
    setSavedCollapsed(next);
    try { localStorage.setItem(COLLAPSED_KEY, String(next)); } catch { /* ignore */ }
  };

  // 놓는 즉시 저장하고, 저장하지 못하면 마지막으로 저장된 순서로 되돌린다
  const orderResult = {
    onSaved: (next: ServerPrefs) => onModuleOrderSaved?.(next),
    onFailed: (savedOrder: string[]) => {
      setSidebarModules((prev) => sortByOrder(prev, savedOrder));
      toast({ variant: "error", message: t("sidebar.orderSaveFailed") });
    },
  };
  const latestOrderResult = useRef(orderResult);
  latestOrderResult.current = orderResult;
  const orderSaverRef = useRef<OrderSaver<ServerPrefs> | null>(null);
  orderSaverRef.current ??= new OrderSaver<ServerPrefs>({
    save: (moduleOrder) => savePrefs({ moduleOrder }),
    onSaved: (next) => latestOrderResult.current.onSaved(next),
    onFailed: (savedOrder) => latestOrderResult.current.onFailed(savedOrder),
  });
  const orderSaver = orderSaverRef.current;

  // 로그인 후(currentUser 존재) GET /core/modules/me 로 사용자 모듈 목록 조회
  useEffect(() => {
    if (!currentUser) {
      setSidebarModules([]);
      return;
    }

    let cancelled = false;
    apiFetch("/core/modules/me")
      .then((r) => r.json())
      .then((json: { success: boolean; data?: { modules: SidebarModule[] } }) => {
        if (json.success && !cancelled) {
          // 활성화(enabled: true)된 모듈만 사이드바에 표시
          const next = (json.data?.modules ?? []).filter((m) => m.enabled);
          // 새 순서를 저장하는 중에 받은 목록은 예전 순서일 수 있다
          if (orderSaver.busy) {
            setSidebarModules((prev) => sortByOrder(next, prev.map((m) => m.name)));
          } else {
            orderSaver.setSaved(next.map((m) => m.name));
            setSidebarModules(next);
          }
        }
      })
      .catch(() => { /* 사이드바 모듈 로드 실패는 무음 처리 */ });
    return () => { cancelled = true; };
  }, [currentUser, modulesRevision, orderSaver]);

  const inAdmin = route === "admin" && isAdmin;

  // 앱 메뉴 ↔ 관리자 메뉴로 바뀌면 누른 단추가 사라진다 — 초점을 지금 화면의 메뉴로 옮겨 둔다
  const sidebarRef = useRef<HTMLDivElement>(null);
  const wasInAdmin = useRef(inAdmin);
  useEffect(() => {
    if (wasInAdmin.current === inAdmin) return;
    wasInAdmin.current = inAdmin;
    if (document.activeElement !== document.body) return;
    sidebarRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus({ preventScroll: true });
  }, [inAdmin]);

  const closeDrawer = () => setIsDrawerOpen(false);
  const go = (target: RouteKey, sub?: string) => { onNavigate(target, sub); closeDrawer(); };
  const unreadText = unreadCount > 99 ? "99+" : String(unreadCount);
  const unreadLabel = t("notifications.unreadBadge", { count: unreadCount });
  const item = (target: RouteKey, icon: IconName, label: string) => (
    <NavItem icon={icon} label={label} current={route === target} collapsed={isCollapsed} onClick={() => go(target)} />
  );
  const userName = displayName ?? currentUser?.email ?? "";

  const menu = (
    <div className="shell-sidebar-body" ref={sidebarRef} onKeyDown={moveNavFocus}>
      <nav className="shell-nav" aria-label={inAdmin ? t("admin.menu") : t("sidebar.mainMenu")}>
        {inAdmin ? (
          <AdminNav
            section={toAdminSection(subRoute)}
            collapsed={isCollapsed}
            onOpen={(section) => go("admin", adminSubRoute(section))}
            onLeave={() => { onLeaveAdmin(); closeDrawer(); }}
          />
        ) : (
          <>
            <ul className="shell-nav-list">
              <li>{item("home", "home", t("nav.home"))}</li>
              <li>
                <NavItem
                  icon="bell"
                  label={t("nav.notifications")}
                  current={route === "notifications"}
                  collapsed={isCollapsed}
                  badge={unreadCount > 0 ? { text: unreadText, label: unreadLabel } : undefined}
                  onClick={() => go("notifications")}
                />
              </li>
            </ul>
            <p className="shell-nav-label" aria-hidden="true">{t("nav.modules")}</p>
            <SidebarModuleList
              modules={sidebarModules}
              route={route}
              subRoute={subRoute}
              moduleSubNav={moduleSubNav}
              collapsed={isCollapsed}
              onOpen={(hash) => { window.location.hash = hash; closeDrawer(); }}
              onReorder={(names) => {
                setSidebarModules((prev) => sortByOrder(prev, names));
                void orderSaver.push(names);
              }}
            />
            <ul className="shell-nav-list shell-nav-market">
              <li>{item("marketplace", "blocks", t("nav.marketplace"))}</li>
            </ul>
          </>
        )}
      </nav>

      <div className="shell-sidebar-footer">
        {!inAdmin && (
          <ul className="shell-nav-list">
            <li>{item("settings", "settings", t("nav.settings"))}</li>
            {isAdmin && <li>{item("admin", "shield", t("nav.admin"))}</li>}
          </ul>
        )}
        {currentUser && (
          <NavTip text={userName} show={isCollapsed}>
            <div className="shell-account">
              <Menu
                label={t("sidebar.accountMenu", { name: userName })}
                align="start"
                trigger={
                  <>
                    <span className="shell-user-avatar" aria-hidden="true">{userName.charAt(0).toUpperCase() || "?"}</span>
                    <span className="shell-user-info">
                      <span className="shell-user-name">{userName}</span>
                      <span className="shell-user-role">{isAdmin ? t("sidebar.role.admin") : t("sidebar.role.user")}</span>
                    </span>
                    <Icon name="chevrons-up-down" className="shell-user-more" />
                  </>
                }
                items={[
                  { id: "account", label: t("settings.tabs.account"), icon: "key-round", onSelect: () => go("settings", "account") },
                  { id: "logout", label: t("nav.signOut"), icon: "log-out", separated: true, onSelect: () => { closeDrawer(); onLogout(); } },
                ]}
              />
            </div>
          </NavTip>
        )}
      </div>
    </div>
  );

  const toggleLabel = isCollapsed ? t("sidebar.expand") : t("sidebar.collapse");

  return (
    <div className="shell" data-phone={isPhone ? "" : undefined} data-sidebar-collapsed={isCollapsed ? "" : undefined}>
      {isPhone ? (
        <Drawer open={isDrawerOpen} onClose={closeDrawer} title={inAdmin ? t("admin.menu") : t("sidebar.mainMenu")} side="left" className="shell-drawer">
          {menu}
        </Drawer>
      ) : (
        <aside className="shell-sidebar" aria-label={t("sidebar.ariaLabel")}>
          <div className="shell-brand">
            {!isCollapsed && (
              <>
                <img className="shell-brand-logo" src="/icons/icon.svg" alt="" aria-hidden="true" />
                <span className="shell-brand-name">Fieldstack</span>
              </>
            )}
            <Tooltip text={toggleLabel} side={isCollapsed ? "right" : "bottom"}>
              <button type="button" className="shell-collapse-btn" onClick={toggleCollapsed} aria-label={toggleLabel} aria-expanded={!isCollapsed}>
                <Icon name="panel-left" size="lg" />
              </button>
            </Tooltip>
          </div>
          {menu}
        </aside>
      )}

      <div className="shell-body">
        {isPhone && (
          <div className="shell-mobile-topbar">
            <button
              type="button"
              className="shell-topbar-btn"
              onClick={() => setIsDrawerOpen(true)}
              aria-label={t("sidebar.openMenu")}
              aria-haspopup="dialog"
              aria-expanded={isDrawerOpen}
            >
              <Icon name="menu" size="lg" />
            </button>
            <img className="shell-brand-logo" src="/icons/icon.svg" alt="" aria-hidden="true" />
            <span className="shell-brand-name">Fieldstack</span>
            <button
              type="button"
              className="shell-topbar-btn shell-topbar-bell"
              onClick={() => onNavigate("notifications")}
              aria-label={unreadCount > 0 ? unreadLabel : t("nav.notifications")}
            >
              <Icon name="bell" size="lg" />
              {unreadCount > 0 && <span className="shell-topbar-badge">{unreadText}</span>}
            </button>
          </div>
        )}

        {updateBanner}
        {notice && (
          <div className="shell-notice" role="status" aria-live="polite">
            <span className="shell-notice-dot" aria-hidden="true" />
            {notice}
          </div>
        )}
        <main className="shell-content">
          <div className="shell-page" data-width={pageWidth}>{children}</div>
        </main>
      </div>
    </div>
  );
}
