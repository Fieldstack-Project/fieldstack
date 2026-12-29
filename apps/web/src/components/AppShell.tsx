import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from 'react-i18next';

import { useToast } from "@fieldstack/controls";

import "../styles/shell.css";

import { apiFetch } from "../lib/apiFetch";
import { OrderSaver } from "../lib/dragReorder";
import { sortByOrder } from "../lib/moduleOrder";
import { savePrefs, type ServerPrefs } from "../lib/userPrefs";
import type { ModuleSubRoute } from "../moduleRegistry";
import { SidebarModuleList, type SidebarModule } from "./SidebarModuleList";

// 코어 라우트 + 설치된 모듈 이름도 RouteKey에 포함 (가계부: "ledger" 등)
export type CoreRouteKey = "login" | "forgot-password" | "invite" | "home" | "marketplace" | "admin" | "change-password" | "notifications";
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
  onNavigate: (route: RouteKey) => void;
  onLogout: () => void;
  onOpenSettings: () => void;
  children: ReactNode;
}

// nav list 내 ArrowUp/ArrowDown 키보드 탐색
function handleNavKeyDown(e: React.KeyboardEvent<HTMLUListElement>) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = Array.from(
    e.currentTarget.querySelectorAll<HTMLButtonElement>('button.shell-nav-item'),
  );
  const idx = items.indexOf(document.activeElement as HTMLButtonElement);
  if (idx === -1) return;
  e.preventDefault();
  const next = e.key === 'ArrowDown'
    ? items[(idx + 1) % items.length]
    : items[(idx - 1 + items.length) % items.length];
  next?.focus();
}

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
  onNavigate,
  onLogout,
  onOpenSettings,
  children,
}: AppShellProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const userInitial = (displayName ?? currentUser?.email)?.charAt(0).toUpperCase() ?? "?";
  const [isMobileOpen, setIsMobileOpen] = useState(false);
  const [sidebarModules, setSidebarModules] = useState<SidebarModule[]>([]);
  const [isCollapsed, setIsCollapsed] = useState(() => {
    try { return localStorage.getItem("fs_sidebar_collapsed") === "true"; } catch { return false; }
  });

  const toggleCollapsed = () => {
    setIsCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem("fs_sidebar_collapsed", String(next)); } catch { /* ignore */ }
      return next;
    });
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

  const closeMobileMenu = () => setIsMobileOpen(false);
  const navAndClose = (target: RouteKey) => { onNavigate(target); closeMobileMenu(); };

  return (
    <div className="shell" data-sidebar-collapsed={isCollapsed ? "" : undefined}>
      {/* ── 모바일 오버레이 ──────────────────────────────── */}
      {isMobileOpen && (
        <div
          className="shell-drawer-overlay"
          onClick={closeMobileMenu}
          aria-hidden="true"
        />
      )}

      {/* ── Sidebar ─────────────────────────────────────── */}
      <aside
        className="shell-sidebar"
        data-mobile-open={isMobileOpen ? "" : undefined}
        aria-label={t('sidebar.ariaLabel')}
      >
        <div className="shell-brand">
          <img className="shell-brand-logo" src="/icons/icon.svg" alt="" aria-hidden="true" />
          <span className="shell-brand-name">Fieldstack</span>
          {/* 데스크톱: 접기/펼치기 버튼 */}
          <button
            type="button"
            className="shell-collapse-btn"
            onClick={toggleCollapsed}
            aria-label={isCollapsed ? t('sidebar.expand') : t('sidebar.collapse')}
            aria-expanded={!isCollapsed}
          >
            <span aria-hidden="true">{isCollapsed ? "›" : "‹"}</span>
          </button>
          {/* 모바일: 닫기 버튼 */}
          <button
            type="button"
            className="shell-drawer-close"
            onClick={closeMobileMenu}
            aria-label={t('sidebar.closeMenu')}
          >
            ✕
          </button>
        </div>

        <nav className="shell-nav" aria-label={t("sidebar.mainMenu")}>
          {/* Workspace */}
          <p className="shell-nav-label" aria-hidden="true">{t('nav.workspace')}</p>
          <ul className="shell-nav-list" onKeyDown={handleNavKeyDown}>
            <li>
              <button
                type="button"
                className="shell-nav-item"
                data-label={t('nav.home')}
                aria-current={route === "home" ? "page" : undefined}
                onClick={() => navAndClose("home")}
              >
                <span className="shell-nav-icon" aria-hidden="true">⊞</span>
                <span className="shell-nav-text">{t('nav.home')}</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className="shell-nav-item"
                data-label={t('nav.notifications')}
                aria-current={route === "notifications" ? "page" : undefined}
                onClick={() => navAndClose("notifications")}
              >
                <span className="shell-nav-icon" aria-hidden="true">🔔</span>
                <span className="shell-nav-text">{t('nav.notifications')}</span>
                {unreadCount > 0 && (
                  <span className="shell-nav-badge" aria-label={t('notifications.unreadBadge', { count: unreadCount })}>
                    {unreadCount > 99 ? "99+" : unreadCount}
                  </span>
                )}
              </button>
            </li>
            <li>
              <button
                type="button"
                className="shell-nav-item"
                data-label={t('nav.marketplace')}
                aria-current={route === "marketplace" ? "page" : undefined}
                onClick={() => navAndClose("marketplace")}
              >
                <span className="shell-nav-icon" aria-hidden="true">⬡</span>
                <span className="shell-nav-text">{t('nav.marketplace')}</span>
              </button>
            </li>
          </ul>

          {/* Modules */}
          <p className="shell-nav-label" aria-hidden="true">{t('nav.modules')}</p>
          <SidebarModuleList
            modules={sidebarModules}
            route={route}
            subRoute={subRoute}
            moduleSubNav={moduleSubNav}
            onOpen={(hash) => { window.location.hash = hash; closeMobileMenu(); }}
            onReorder={(names) => {
              setSidebarModules((prev) => sortByOrder(prev, names));
              void orderSaver.push(names);
            }}
            onNavKeyDown={handleNavKeyDown}
          />
        </nav>

        {/* Footer */}
        <div className="shell-sidebar-footer">
          {currentUser && (
            <div className="shell-user" title={isCollapsed || displayName ? currentUser.email : undefined}>
              <div className="shell-user-avatar" aria-hidden="true">{userInitial}</div>
              <div className="shell-user-info">
                <p className="shell-user-email">{displayName ?? currentUser.email}</p>
                <p className="shell-user-role">{isAdmin ? t('sidebar.role.admin') : t('sidebar.role.user')}</p>
              </div>
            </div>
          )}
          <button
            type="button"
            className="shell-nav-item"
            data-label={t('nav.settings')}
            onClick={() => { onOpenSettings(); closeMobileMenu(); }}
          >
            <span className="shell-nav-icon" aria-hidden="true">⚙</span>
            <span className="shell-nav-text">{t('nav.settings')}</span>
          </button>
          {isAdmin && (
            <button
              type="button"
              className="shell-nav-item"
              data-label={t('nav.admin')}
              aria-current={route === "admin" ? "page" : undefined}
              onClick={() => navAndClose("admin")}
            >
              <span className="shell-nav-icon" aria-hidden="true">⚡</span>
              <span className="shell-nav-text">{t('nav.admin')}</span>
            </button>
          )}
          <button
            type="button"
            className="shell-nav-item shell-nav-item-danger"
            data-label={t('nav.signOut')}
            onClick={() => { onLogout(); closeMobileMenu(); }}
          >
            <span className="shell-nav-icon" aria-hidden="true">→</span>
            <span className="shell-nav-text">{t('nav.signOut')}</span>
          </button>
        </div>
      </aside>

      {/* ── Body ─────────────────────────────────────────── */}
      <div className="shell-body">
        {/* 모바일 상단 바 */}
        <div className="shell-mobile-topbar">
          <button
            type="button"
            className="shell-hamburger"
            onClick={() => setIsMobileOpen(true)}
            aria-label={t('sidebar.openMenu')}
            aria-expanded={isMobileOpen}
          >
            <span aria-hidden="true">☰</span>
          </button>
          <img className="shell-brand-logo" src="/icons/icon.svg" alt="" aria-hidden="true" />
          <span className="shell-brand-name">Fieldstack</span>
          <button
            type="button"
            className="shell-topbar-bell"
            onClick={() => onNavigate("notifications")}
            aria-label={unreadCount > 0 ? t('notifications.unreadBadge', { count: unreadCount }) : t('nav.notifications')}
          >
            <span aria-hidden="true">🔔</span>
            {unreadCount > 0 && <span className="shell-topbar-badge">{unreadCount > 99 ? "99+" : unreadCount}</span>}
          </button>
        </div>

        {updateBanner}
        {notice && (
          <div className="shell-notice" role="status" aria-live="polite">
            <span className="shell-notice-dot" aria-hidden="true" />
            {notice}
          </div>
        )}
        <main className="shell-content">
          {children}
        </main>
      </div>
    </div>
  );
}
