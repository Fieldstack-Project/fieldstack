import { Suspense, type FormEvent, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { useTranslation } from "react-i18next";

import { setSessionExpiredHandler, apiFetch } from "./lib/apiFetch";

// i18n 초기화 — 다른 import보다 먼저 로드되어야 함
import './i18n/index';
import { changeLanguage } from './i18n/index';

import "./styles/global.css";
import "./styles/login.css";
import "./styles/setup-wizard.css";
import "@fieldstack/controls/styles";

import { AppShell, type RouteKey } from "./components/AppShell";
import { AdminPinModal } from "./components/AdminPinModal";
import { HomeView } from "./views/HomeView";
import { LoginView } from "./views/LoginView";
import { SettingsView } from "./views/SettingsView";
import { AdminView } from "./views/AdminView";
import { MarketplaceView } from "./views/MarketplaceView";
import { ChangePasswordView } from "./views/ChangePasswordView";
import { ForgotPasswordView } from "./views/ForgotPasswordView";
import { SetupWizardView } from "./views/SetupWizardView";
import { SystemStatusView, fetchServerStatus, type ServerStatus } from "./views/SystemStatusView";
import {
  MODULE_SUB_NAV,
  getModuleView,
  preloadModuleViews,
  registerModuleLocales,
} from "./moduleRegistry";
import {
  canStoreRedirectTarget,
  getDeepLinkTarget,
  getRouteFromHash,
  getSubRouteFromHash,
} from "./routeConfig";

// ─── Theme ────────────────────────────────────────────────────
type ThemeSetting = "light" | "dark" | "system";

function applyTheme(setting: ThemeSetting) {
  const root = document.documentElement;
  if (setting === "system") {
    root.removeAttribute("data-theme");
  } else {
    root.setAttribute("data-theme", setting);
  }
  try { localStorage.setItem("fs_theme", setting); } catch { /* ignore */ }
}

function runWhenBrowserIdle(task: () => void): () => void {
  // requestIdleCallback 지원 브라우저에서는 유휴 시간에 실행하고,
  // 미지원 브라우저에서는 짧은 setTimeout으로 동작을 에뮬레이션한다.
  const idleWindow = window as Window & {
    requestIdleCallback?: (callback: () => void) => number;
    cancelIdleCallback?: (id: number) => void;
  };

  if (idleWindow.requestIdleCallback) {
    const idleId = idleWindow.requestIdleCallback(task);
    return () => idleWindow.cancelIdleCallback?.(idleId);
  }

  const timeoutId = window.setTimeout(task, 120);
  return () => window.clearTimeout(timeoutId);
}

function loadTheme(): ThemeSetting {
  try {
    const saved = localStorage.getItem("fs_theme");
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch { /* ignore */ }
  return "system";
}

// 초기 테마 적용 (React 렌더 전에 FOUC 방지)
applyTheme(loadTheme());
// 모듈 i18n 번역 리소스를 앱 부트 시점에 선등록해
// 모듈 첫 진입 시 영어 -> 한국어로 늦게 바뀌는 깜빡임을 줄인다.
registerModuleLocales();

// ─── Storage Keys ─────────────────────────────────────────────
const SS = {
  auth:            "fs_auth",
  admin:           "fs_admin",
  pinVerified:     "fs_pin_verified",
  email:           "fs_email",
  mustChangePw:    "fs_must_change_pw",
  token:           "fs_token",
  refresh:         "fs_refresh",
} as const;

const LS = {
  firstVisitShown: "fs_first_visit_shown",
  startupRoute:    "fs_startup_route",
} as const;

// 개인화: 로그인 후 첫 화면 설정
type StartupRoute = "home" | "marketplace";

function loadStartupRoute(): StartupRoute {
  try {
    const saved = localStorage.getItem(LS.startupRoute);
    if (saved === "marketplace") return "marketplace";
  } catch { /* ignore */ }
  return "home";
}

// ─── App Root ─────────────────────────────────────────────────
function App() {
  const { t } = useTranslation();
  const [theme, setTheme] = useState<ThemeSetting>(loadTheme);

  const handleThemeChange = (next: ThemeSetting) => {
    setTheme(next);
    applyTheme(next);
  };

  const [isAuthenticated, setIsAuthenticated] = useState(
    () => sessionStorage.getItem(SS.auth) === "true",
  );
  const [isAdmin, setIsAdmin] = useState(
    () => sessionStorage.getItem(SS.admin) === "true",
  );
  const [isPinVerified, setIsPinVerified] = useState(
    () => sessionStorage.getItem(SS.pinVerified) === "true",
  );
  const [pinVerifiedAt, setPinVerifiedAt] = useState<number | null>(null);
  // OTP 인증 대기 중인 이메일 + challengeId (로그인 완료 전 임시 상태 — sessionStorage 미저장)
  const [pendingOtpEmail, setPendingOtpEmail] = useState<string | null>(null);
  const [pendingChallengeId, setPendingChallengeId] = useState<string | null>(null);
  const [otpApiError, setOtpApiError] = useState<string | null>(null);

  // 로그인 실패 상태
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginAttempts, setLoginAttempts] = useState(0);
  const [loginLockedUntil, setLoginLockedUntil] = useState<number | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);

  // 시도 횟수 제한은 서버가 한다 (연속 5번 틀리면 잠김). 잠기면 서버가 429와 남은 시간을 준다.
  const isLocked = loginLockedUntil !== null && Date.now() < loginLockedUntil;

  // 서버가 알려 준 잠금 시간이 지나면 다시 입력할 수 있게
  useEffect(() => {
    if (loginLockedUntil === null) return;
    const left = loginLockedUntil - Date.now();
    const id = setTimeout(() => {
      setLoginLockedUntil(null);
      setLoginAttempts(0);
    }, Math.max(0, left));
    return () => clearTimeout(id);
  }, [loginLockedUntil]);
  const [currentUser, setCurrentUser] = useState<{ email: string } | null>(
    () => {
      const email = sessionStorage.getItem(SS.email);
      return email ? { email } : null;
    },
  );
  const [mustChangePassword, setMustChangePassword] = useState(
    () => sessionStorage.getItem(SS.mustChangePw) === "true",
  );
  // 딥 링크: 비인증 상태에서 진입한 app route (로그인 후 복귀)
  const [redirectAfterLogin, setRedirectAfterLogin] = useState<RouteKey | null>(
    () => (sessionStorage.getItem(SS.auth) === "true" ? null : getDeepLinkTarget(window.location.hash)),
  );
  // 첫 방문 온보딩 배너
  const [isFirstVisit, setIsFirstVisit] = useState(false);

  const onDismissFirstVisit = () => {
    setIsFirstVisit(false);
    try { localStorage.setItem(LS.firstVisitShown, "true"); } catch { /* ignore */ }
  };

  const [startupRoute, setStartupRoute] = useState<StartupRoute>(loadStartupRoute);
  const onStartupRouteChange = (route: StartupRoute) => {
    setStartupRoute(route);
    try { localStorage.setItem(LS.startupRoute, route); } catch { /* ignore */ }
  };

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isPinModalOpen, setIsPinModalOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [route, setRoute] = useState<RouteKey>(() => getRouteFromHash(window.location.hash));
  const [subRoute, setSubRoute] = useState<string>(() => getSubRouteFromHash(window.location.hash));

  useEffect(() => {
    const handleHashChange = () => {
      const next = getRouteFromHash(window.location.hash);
      const nextSub = getSubRouteFromHash(window.location.hash);
      setRoute(next);
      setSubRoute(nextSub);
      // 비인증 상태에서 app route로 hash 변경 시 redirect 대상 갱신
      if (sessionStorage.getItem(SS.auth) !== "true" && canStoreRedirectTarget(next)) {
        setRedirectAfterLogin(next);
      }
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  // 페이지 새로고침 후 세션 복원 시에도 만료 핸들러 등록
  // (handleLoginSuccess를 거치지 않고 sessionStorage에서 바로 복원되는 경우 대응)
  useEffect(() => {
    if (isAuthenticated) {
      setSessionExpiredHandler(() => onLogout(true));
    }
    return () => setSessionExpiredHandler(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated]);

  // 초기 로그인 이후 idle 타이밍에 모듈 청크를 미리 받아 첫 진입 체감 지연을 줄인다.
  useEffect(() => {
    if (!isAuthenticated) return;
    return runWhenBrowserIdle(() => {
      void preloadModuleViews();
    });
  }, [isAuthenticated]);

  // 관리자 PIN 세션 30분 만료
  useEffect(() => {
    if (!isPinVerified || pinVerifiedAt === null) return;
    const remaining = pinVerifiedAt + 30 * 60 * 1000 - Date.now();
    if (remaining <= 0) {
      setIsPinVerified(false);
      setPinVerifiedAt(null);
      sessionStorage.removeItem(SS.pinVerified);
      setNotice("관리자 세션이 만료되었습니다. 다시 인증해 주세요.");
      return;
    }
    const timer = setTimeout(() => {
      setIsPinVerified(false);
      setPinVerifiedAt(null);
      sessionStorage.removeItem(SS.pinVerified);
      setNotice("관리자 세션이 만료되었습니다. 다시 인증해 주세요.");
    }, remaining);
    return () => clearTimeout(timer);
  }, [isPinVerified, pinVerifiedAt]);

  const effectiveRoute = useMemo<RouteKey>(() => {
    // OTP 대기 중: login 화면 유지 (LoginView 내부에서 step 전환)
    if (pendingOtpEmail) return "login";
    // 미인증: login / forgot-password만 허용
    if (!isAuthenticated) {
      return route === "forgot-password" ? "forgot-password" : "login";
    }
    // 비밀번호 변경 강제
    if (mustChangePassword && route !== "change-password") return "change-password";
    return route;
  }, [isAuthenticated, mustChangePassword, pendingOtpEmail, route]);

  useEffect(() => {
    // 인증/비인증 가드로 effectiveRoute가 바뀔 때 해시를 일치시킨다.
    // 모듈 라우트는 subRoute를 보존해 #ledger/import 같은 주소가 사라지지 않게 처리한다.
    const shouldKeepSubRoute = getModuleView(effectiveRoute) !== null && subRoute.length > 0;
    const expectedHash = shouldKeepSubRoute ? `#${effectiveRoute}/${subRoute}` : `#${effectiveRoute}`;
    if (window.location.hash !== expectedHash) {
      window.location.hash = expectedHash;
    }
  }, [effectiveRoute, subRoute]);

  const navigate = (nextRoute: RouteKey) => {
    setRoute(nextRoute);
    window.location.hash = nextRoute;
  };

  const ActiveModuleView = getModuleView(effectiveRoute);

  const applyServerLanguagePreference = async (): Promise<void> => {
    // 로그인 직후 서버 저장 언어를 먼저 반영해
    // 페이지 진입 후 번역이 뒤늦게 바뀌는 체감을 줄인다.
    try {
      const response = await apiFetch("/core/users/me/settings");
      const json = await response.json() as { success: boolean; data?: { language?: string } };
      const language = json.data?.language;
      if (json.success && typeof language === "string" && language.length > 0) {
        await changeLanguage(language);
      }
    } catch {
      // 언어 설정 로드 실패는 무음 처리
    }
  };

  // ── 로그인 성공 시 공통 처리 ─────────────────────────────────
  const handleLoginSuccess = (email: string, isAdmin: boolean, isTempPassword: boolean) => {
    setLoginError(null);
    setLoginAttempts(0);
    setLoginLockedUntil(null);
    setSessionExpired(false);
    setIsAuthenticated(true);
    setIsAdmin(isAdmin);
    if (isAdmin) sessionStorage.setItem(SS.admin, "true");
    setCurrentUser({ email });
    sessionStorage.setItem(SS.auth, "true");
    sessionStorage.setItem(SS.email, email);

    if (isTempPassword) {
      setMustChangePassword(true);
      sessionStorage.setItem(SS.mustChangePw, "true");
      navigate("change-password");
      return;
    }

    setNotice("로그인 성공.");
    try {
      if (localStorage.getItem(LS.firstVisitShown) !== "true") setIsFirstVisit(true);
    } catch { /* ignore */ }

    // 화면 이동 전에 서버 언어 설정을 우선 반영해 en → ko 깜빡임을 줄인다.
    void applyServerLanguagePreference().finally(() => {
      const target = redirectAfterLogin ?? startupRoute;
      setRedirectAfterLogin(null);
      navigate(target);
    });
  };

  // Auth handlers
  const onLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isLocked) return;

    const formData = new FormData(event.currentTarget);
    const email = (formData.get("email") as string | null) ?? "";
    const password = (formData.get("password") as string | null) ?? "";

    try {
      type LoginResponse = {
        success: boolean;
        error?: string;
        data?: {
          type: "session";
          tokens: { accessToken: string; refreshToken: string };
          isTempPassword: boolean;
          isAdmin: boolean;
        } | {
          type: "totp_required";
          challengeId: string;
          userId: string;
        };
        retryAfterSeconds?: number;
      };

      const res = await fetch("/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const json = await res.json() as LoginResponse;

      if (res.status === 429) {
        setLoginLockedUntil(Date.now() + (json.retryAfterSeconds ?? 60) * 1000);
        setLoginError(null);
        return;
      }
      if (!res.ok || !json.success) {
        setLoginAttempts(loginAttempts + 1);
        setLoginError(t('login.errors.invalidCredentials'));
        return;
      }

      const data = json.data!;

      if (data.type === "totp_required") {
        setLoginError(null);
        setLoginAttempts(0);
        setPendingOtpEmail(email);
        setPendingChallengeId(data.challengeId);
        setOtpApiError(null);
        return;
      }

      // type === "session"
      sessionStorage.setItem(SS.token, data.tokens.accessToken);
      sessionStorage.setItem(SS.refresh, data.tokens.refreshToken);
      handleLoginSuccess(email, data.isAdmin, data.isTempPassword);
    } catch {
      setLoginError(t('login.errors.serverError'));
    }
  };

  const onPasswordChanged = () => {
    setMustChangePassword(false);
    sessionStorage.removeItem(SS.mustChangePw);
    setNotice("비밀번호가 변경되었습니다.");
    navigate("home");
  };

  const onOtpVerified = async (code: string) => {
    if (!pendingOtpEmail) return;
    const email = pendingOtpEmail;

    if (!pendingChallengeId) return;
    try {
      type TotpResponse = {
        success: boolean;
        error?: string;
        data?: { accessToken: string; refreshToken: string; isTempPassword: boolean };
      };
      const res = await fetch("/auth/totp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId: pendingChallengeId, code }),
      });
      const json = await res.json() as TotpResponse;

      if (res.status === 429) {
        setOtpApiError(json.error ?? "시도가 너무 많습니다. 잠시 뒤에 다시 시도하세요.");
        return;
      }
      if (!res.ok || !json.success) {
        setOtpApiError("인증 코드가 올바르지 않습니다.");
        return;
      }

      setOtpApiError(null);
      sessionStorage.setItem(SS.token, json.data!.accessToken);
      sessionStorage.setItem(SS.refresh, json.data!.refreshToken);
      setPendingOtpEmail(null);
      setPendingChallengeId(null);
      handleLoginSuccess(email, false, json.data!.isTempPassword);
      setNotice("2단계 인증 완료.");
    } catch {
      setOtpApiError("서버 연결에 실패했습니다.");
    }
  };

  const onOtpCancel = () => {
    setPendingOtpEmail(null);
    setPendingChallengeId(null);
    setOtpApiError(null);
    navigate("login");
  };

  const onPinVerified = () => {
    setIsAdmin(true);
    setIsPinVerified(true);
    setPinVerifiedAt(Date.now());
    setIsPinModalOpen(false);
    sessionStorage.setItem(SS.admin, "true");
    sessionStorage.setItem(SS.pinVerified, "true");
    setNotice("관리자 인증 완료. 30분간 유효합니다.");
    navigate("admin");
  };

  const onLogout = (expired = false) => {
    // 토큰이 있으면 서버 세션 폐기 (실패해도 로컬 상태는 초기화)
    const token = sessionStorage.getItem(SS.token);
    if (token) {
      fetch("/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => { /* ignore */ });
    }

    setIsAuthenticated(false);
    setIsAdmin(false);
    setIsPinVerified(false);
    setPinVerifiedAt(null);
    setCurrentUser(null);
    sessionStorage.removeItem(SS.auth);
    sessionStorage.removeItem(SS.admin);
    sessionStorage.removeItem(SS.pinVerified);
    sessionStorage.removeItem(SS.email);
    sessionStorage.removeItem(SS.token);
    sessionStorage.removeItem(SS.refresh);
    setLoginError(null);
    setLoginAttempts(0);
    setLoginLockedUntil(null);
    setSessionExpired(expired);
    setNotice(expired ? "" : "로그아웃 되었습니다.");
    navigate("login");
  };

  // Login page (no shell) — OTP step도 이 안에서 처리
  if (effectiveRoute === "login") {
    return (
      <main className="auth-shell">
        <section className="auth-layout">
          <LoginView
            onLogin={onLogin}
            onForgotPassword={() => navigate("forgot-password")}
            pendingEmail={pendingOtpEmail}
            onOtpVerified={onOtpVerified}
            onOtpCancel={onOtpCancel}
            otpApiError={otpApiError}
            loginError={loginError}
            loginAttempts={loginAttempts}
            isLocked={isLocked}
            sessionExpired={sessionExpired}
          />
        </section>
      </main>
    );
  }

  // 비밀번호 찾기 (no shell)
  if (effectiveRoute === "forgot-password") {
    return (
      <ForgotPasswordView
        onBack={() => navigate("login")}
        onRecovered={() => {
          setNotice("비밀번호가 복구되었습니다. 새 비밀번호로 로그인하세요.");
          navigate("login");
        }}
      />
    );
  }

  // 비밀번호 강제 변경 (shell 없이 전체 화면)
  if (effectiveRoute === "change-password") {
    return (
      <ChangePasswordView
        isFirstLogin={mustChangePassword}
        onChanged={onPasswordChanged}
      />
    );
  }

  return (
    <>
      {isPinModalOpen && (
        <AdminPinModal
          onVerified={onPinVerified}
          onClose={() => setIsPinModalOpen(false)}
        />
      )}
      <AppShell
        route={effectiveRoute}
        subRoute={subRoute}
        moduleSubNav={MODULE_SUB_NAV}
        isAdmin={isAdmin}
        currentUser={currentUser}
        notice={notice}
        onNavigate={navigate}
        onLogout={onLogout}
        onOpenSettings={() => setIsSettingsOpen(true)}
      >
        {effectiveRoute === "home" && (
          <HomeView
            isAdmin={isAdmin}
            isFirstVisit={isFirstVisit}
            onDismissFirstVisit={onDismissFirstVisit}
            onOpenSettings={() => setIsSettingsOpen(true)}
            onNavigateAdmin={() => navigate("admin")}
          />
        )}
        {effectiveRoute === "marketplace" && <MarketplaceView />}
        {effectiveRoute === "admin" && (
          <AdminView
            isPinVerified={isPinVerified}
            onRequestPin={() => setIsPinModalOpen(true)}
          />
        )}
        {/* ── 모듈 뷰 ────────────────────────────────────── */}
        {ActiveModuleView && (
          <Suspense
            fallback={(
              <div style={{ minHeight: 240, display: "flex", alignItems: "center", justifyContent: "center" }}>
                <span className="setup-spinner" style={{ width: 24, height: 24, borderWidth: 3 }} />
              </div>
            )}
          >
            <ActiveModuleView subRoute={subRoute} />
          </Suspense>
        )}
        {isSettingsOpen && (
          <SettingsView
            theme={theme}
            onThemeChange={handleThemeChange}
            initialStartupRoute={startupRoute}
            onStartupRouteChange={onStartupRouteChange}
            onClose={() => setIsSettingsOpen(false)}
            onSaved={() => setNotice("설정이 저장되었습니다.")}
          />
        )}
      </AppShell>
    </>
  );
}

// ─── Setup Status Check ───────────────────────────────────────
// 서버 상태(/setup/status)에 따라 화면을 고른다.
//   installed=false, state=setup/installing → 설치 마법사
//   installed=false, state=recovery_needed  → 복구 안내 (기존 데이터가 있어 새 관리자 등록을 막음)
//   installed=true,  state=starting/error/restoring → 서버 상태 화면 (DB 장애·백업 복원 중 — 설치 마법사는 열지 않음)
//   그 밖(ready, 또는 state를 주지 않는 예전 서버)  → 앱
type SetupView = "checking" | "required" | "status" | "done";

function viewFor(status: ServerStatus): SetupView {
  if (status.state === "recovery_needed" || status.state === "starting" || status.state === "error" || status.state === "stopping" || status.state === "restoring") {
    return "status";
  }
  if (status.installed === false) return "required";
  return "done";
}

function AppRoot() {
  const [view, setView] = useState<SetupView>("checking");
  const [serverStatus, setServerStatus] = useState<ServerStatus | null>(null);

  const apply = (status: ServerStatus) => {
    setServerStatus(status);
    setView(viewFor(status));
  };

  useEffect(() => {
    let cancelled = false;

    const check = async (attempt = 0): Promise<void> => {
      if (cancelled) return;
      try {
        const status = await fetchServerStatus();
        if (!cancelled) apply(status);
      } catch {
        // API 아직 미준비(ECONNREFUSED) — 최대 5회까지 600ms 간격으로 재시도
        if (attempt < 5 && !cancelled) {
          await new Promise<void>((r) => setTimeout(r, 600));
          return check(attempt + 1);
        }
        if (!cancelled) setView("done");
      }
    };

    void check();
    return () => { cancelled = true; };
  }, []);

  if (view === "checking") {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <span className="setup-spinner" style={{ width: 24, height: 24, borderWidth: 3 }} />
      </div>
    );
  }

  if (view === "status" && serverStatus) {
    return <SystemStatusView status={serverStatus} onChange={apply} />;
  }

  if (view === "required") {
    return (
      <SetupWizardView onComplete={() => setView("done")} />
    );
  }

  return <App />;
}

// ─── Bootstrap ────────────────────────────────────────────────
console.log("Fieldstack Web bootstrap initialized");

const appRootElement = document.querySelector<HTMLDivElement>("#app");
if (appRootElement === null) {
  throw new Error("App root element '#app' was not found.");
}

createRoot(appRootElement).render(<AppRoot />);
