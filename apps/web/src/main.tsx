import { Suspense, type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useTranslation } from "react-i18next";

import { ToastProvider, useToast } from "@fieldstack/controls";

import {
  apiFetch,
  authSession,
  clearAdminPinGrant,
  setAdminPinPromptHandler,
  setMfaSetupRequiredHandler,
  setSessionExpiredHandler,
} from "./lib/apiFetch";
import { clearDisplayPrefsCache, setDisplayPrefs } from "./lib/displayPrefs";
import { setIdentityGrant } from "./lib/identityGrant";
import type { PasskeySession } from "./lib/passkeys";
import { purgePrivateCaches, registerServiceWorker } from "./lib/pwa";
import { finishSso, takeSsoReturn, type SsoLogin, type SsoNotice } from "./lib/sso";
import { toAdminSection } from "./lib/adminSections";
import { PrefsSaver } from "./lib/prefsSaver";
import { settingsSubRoute, toSettingsTab, type SettingsTab } from "./lib/settingsTabs";
import { applyLook, loadLook, type Look } from "./lib/theme";
import { detectLanguage, fetchPrefs, migrateLocalPrefs, savePrefs, type PrefsPatch, type ServerPrefs } from "./lib/userPrefs";

// i18n 초기화 — 다른 import보다 먼저 로드되어야 함
import './i18n/index';
import { applyServerDefaultLanguage, changeLanguage } from './i18n/index';
import { browserLanguages } from './i18n/detect';

import "./styles/global.css";
import "./styles/login.css";
import "./styles/setup-wizard.css";
import "@fieldstack/controls/styles";

import { AppShell, type RouteKey } from "./components/AppShell";
import { AdminPinModal } from "./components/AdminPinModal";
import { HomeView } from "./views/HomeView";
import { LoginView } from "./views/LoginView";
import { SettingsView } from "./views/SettingsView";
import { NotificationsView } from "./views/NotificationsView";
import { AdminView } from "./views/AdminView";
import { MarketplaceView } from "./views/MarketplaceView";
import { ChangePasswordView } from "./views/ChangePasswordView";
import { ForgotPasswordView } from "./views/ForgotPasswordView";
import { SetupWizardView, type FirstSession } from "./views/SetupWizardView";
import { TotpSetupRequiredView } from "./views/TotpSetupView";
import { SystemStatusView, fetchServerStatus, type ServerStatus } from "./views/SystemStatusView";
import {
  MODULE_SUB_NAV,
  getModuleView,
  getPageWidth,
  preloadModuleViews,
  registerModuleLocales,
} from "./moduleRegistry";
import {
  canStoreRedirectTarget,
  getDeepLinkTarget,
  getInitialRoute,
  getRouteFromHash,
  getSubRouteFromHash,
  signedInHash,
} from "./routeConfig";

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

// 초기 테마·모드 적용 (React 렌더 전) — 원본은 서버 개인 설정, 여기 값은 마지막으로 본 값(캐시)
applyLook(loadLook());
// 모듈 i18n 번역 리소스를 앱 부트 시점에 선등록해
// 모듈 첫 진입 시 영어 -> 한국어로 늦게 바뀌는 깜빡임을 줄인다.
registerModuleLocales();

// 싱글 사인온 공급자에서 돌아왔으면(#sso/<번호>) 번호를 꺼내고 주소 칸을 바로 바꾼다 (방문 기록에 남지 않게)
const ssoReturn = takeSsoReturn();

// ─── Storage Keys ─────────────────────────────────────────────
// 로그인 하나에 딸린 값. 어디에 둘지("로그인 상태 유지")는 authSession이 정한다.
const SS = {
  auth:            "fs_auth",
  admin:           "fs_admin",
  email:           "fs_email",
  mustChangePw:    "fs_must_change_pw",
  mfaSetup:        "fs_mfa_setup",
} as const;

const LS = {
  firstVisitShown: "fs_first_visit_shown",
  startupRoute:    "fs_startup_route",
} as const;

// 개인화: 로그인 후 첫 화면 설정 (원본은 서버 개인 설정. localStorage 값은 예전 버전이 남긴 것 — 처음 로그인 때 서버로 옮김)
type StartupRoute = "home" | "marketplace";

function loadStartupRoute(): StartupRoute {
  try {
    const saved = localStorage.getItem(LS.startupRoute);
    if (saved === "marketplace") return "marketplace";
  } catch { /* ignore */ }
  return "home";
}

// ─── App Root ─────────────────────────────────────────────────
/** justInstalled: 설치 마법사를 막 마치고 들어왔는지 (첫 방문 안내를 보여 준다) */
function App({ justInstalled = false }: { justInstalled?: boolean }) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [look, setLook] = useState<Look>(loadLook);

  const handleLookChange = (next: Look) => {
    setLook(next);
    applyLook(next);
  };

  // 서버의 개인 설정 (로그인 뒤 불러옴). null = 아직 못 불러옴
  const [prefs, setPrefs] = useState<ServerPrefs | null>(null);
  // 모듈 순서를 저장하면 올려서 사이드바·홈이 목록을 다시 받게 한다
  const [modulesRevision, setModulesRevision] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [applyUpdate, setApplyUpdate] = useState<(() => void) | null>(null);

  useEffect(() => {
    registerServiceWorker((apply) => setApplyUpdate(() => apply));
  }, []);

  const [isAuthenticated, setIsAuthenticated] = useState(
    () => authSession.get(SS.auth) === "true",
  );
  const [isAdmin, setIsAdmin] = useState(
    () => authSession.get(SS.admin) === "true",
  );
  // 관리자가 "2단계 인증 요구"를 켰는데 아직 등록하지 않음 — 등록 화면만 보여 준다 (서버도 막음)
  const [mfaSetupRequired, setMfaSetupRequired] = useState(
    () => authSession.get(SS.mfaSetup) === "true",
  );
  // OTP 인증 대기 중인 이메일 + challengeId (로그인 완료 전 임시 상태 — 저장하지 않음)
  const [pendingOtpEmail, setPendingOtpEmail] = useState<string | null>(null);
  const [pendingChallengeId, setPendingChallengeId] = useState<string | null>(null);
  const [pendingRemember, setPendingRemember] = useState(false);
  const [otpApiError, setOtpApiError] = useState<string | null>(null);
  // 싱글 사인온에서 돌아와 결과를 받는 중 / 로그인하지 못한 이유 / 개인 설정에 보여 줄 결과
  const [ssoFinishing, setSsoFinishing] = useState(ssoReturn !== null);
  const [ssoError, setSsoError] = useState<string | null>(null);
  const [ssoNotice, setSsoNotice] = useState<SsoNotice | null>(null);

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
      const email = authSession.get(SS.email);
      return email ? { email } : null;
    },
  );
  const [displayName, setDisplayName] = useState<string | null>(null);
  const [mustChangePassword, setMustChangePassword] = useState(
    () => authSession.get(SS.mustChangePw) === "true",
  );
  // 딥 링크: 비인증 상태에서 진입한 app route (로그인 후 복귀)
  const [redirectAfterLogin, setRedirectAfterLogin] = useState<RouteKey | null>(
    () => (authSession.get(SS.auth) === "true" ? null : getDeepLinkTarget(window.location.hash)),
  );
  // 첫 방문 온보딩 배너
  const [isFirstVisit, setIsFirstVisit] = useState(justInstalled);

  const onDismissFirstVisit = () => {
    setIsFirstVisit(false);
    try { localStorage.setItem(LS.firstVisitShown, "true"); } catch { /* ignore */ }
  };

  const startupRoute: StartupRoute = prefs?.startupRoute ?? loadStartupRoute();

  // 서버가 "관리자 PIN 필요"(403)로 답했을 때 띄우는 PIN 창 — apiFetch가 맞힌 뒤 원래 요청을 다시 보냄
  const [pinPrompt, setPinPrompt] = useState<{ pinSet: boolean; resolve: (ok: boolean) => void } | null>(null);
  const [notice, setNotice] = useState("");
  // 로그인이 남은 채 화면을 정하지 않고("/") 열었는지 — 개인 설정을 읽은 뒤 "첫 화면"으로 옮긴다
  const openedWithoutRoute = useRef(isAuthenticated && getRouteFromHash(window.location.hash) === "login");
  const [route, setRoute] = useState<RouteKey>(() => getInitialRoute(window.location.hash, isAuthenticated));
  const [subRoute, setSubRoute] = useState<string>(() => getSubRouteFromHash(window.location.hash));

  useEffect(() => {
    const handleHashChange = () => {
      const signedIn = authSession.get(SS.auth) === "true";
      // 로그인한 뒤 "뒤로 가기"로 #login 에 오거나 모르는 주소면 홈으로 (방문 기록에는 그 자리를 바꿔 남긴다)
      const hash = signedInHash(window.location.hash, signedIn);
      if (hash !== window.location.hash) window.history.replaceState(null, "", hash);
      const next = getRouteFromHash(window.location.hash);
      const nextSub = getSubRouteFromHash(window.location.hash);
      setRoute(next);
      setSubRoute(nextSub);
      // 비인증 상태에서 app route로 hash 변경 시 redirect 대상 갱신
      if (!signedIn && canStoreRedirectTarget(next)) {
        setRedirectAfterLogin(next);
      }
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  // 페이지 새로고침 후 세션 복원 시에도 만료 핸들러 등록
  // (handleLoginSuccess를 거치지 않고 저장된 로그인에서 바로 복원되는 경우 대응)
  useEffect(() => {
    if (isAuthenticated) {
      setSessionExpiredHandler(() => onLogout(true));
    }
    return () => setSessionExpiredHandler(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated]);

  // "로그인 상태 유지"는 이 브라우저의 탭들이 함께 쓴다 — 다른 탭에서 로그아웃하면 이 탭도 나간다
  useEffect(() => {
    if (!isAuthenticated) return;
    return authSession.onEndedElsewhere(() => leaveSession(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated]);

  // 초기 로그인 이후 idle 타이밍에 모듈 청크를 미리 받아 첫 진입 체감 지연을 줄인다.
  useEffect(() => {
    if (!isAuthenticated) return;
    return runWhenBrowserIdle(() => {
      void preloadModuleViews();
    });
  }, [isAuthenticated]);

  // 관리자 PIN 창: 중요한 작업에서 서버가 PIN을 요구하면 apiFetch가 이 함수를 부른다.
  // 맞힌 PIN의 확인 토큰(5분)은 apiFetch가 메모리에만 들고 있다 — 화면은 PIN을 따로 기억하지 않음.
  useEffect(() => {
    if (!isAuthenticated) return;
    setAdminPinPromptHandler(
      ({ pinSet }) => new Promise<boolean>((resolve) => setPinPrompt({ pinSet, resolve })),
    );
    return () => setAdminPinPromptHandler(null);
  }, [isAuthenticated]);

  const closePinPrompt = (ok: boolean) => {
    pinPrompt?.resolve(ok);
    setPinPrompt(null);
  };

  // 2단계 인증 등록이 필요하다고 서버가 답하면(다른 화면에서 요구를 켠 경우 등) 등록 화면으로
  const markMfaSetupRequired = (required: boolean) => {
    setMfaSetupRequired(required);
    if (required) authSession.set(SS.mfaSetup, "true");
    else authSession.remove(SS.mfaSetup);
  };

  useEffect(() => {
    // 싱글 사인온에서 돌아온 직후에는 저장된 토큰이 예전 것일 수 있다 → 결과를 받은 뒤에 (아래 두 곳도 같음)
    if (!isAuthenticated || ssoFinishing) return;
    setMfaSetupRequiredHandler(() => markMfaSetupRequired(true));
    // 새로 고침으로 세션이 이어질 때: 관리자 여부·2단계 인증 요구를 서버 기준으로 맞춘다
    void apiFetch("/auth/me")
      .then((res) => res.json() as Promise<{ success?: boolean; data?: { email: string; isAdmin: boolean; mfaSetupRequired: boolean; displayName?: string | null } }>)
      .then((json) => {
        if (!json.success || !json.data) return;
        markMfaSetupRequired(json.data.mfaSetupRequired);
        setIsAdmin(json.data.isAdmin);
        setDisplayName(json.data.displayName ?? null);
        // 로그인 칸에 적은 대소문자 말고 계정에 적힌 이메일로
        const { email } = json.data;
        setCurrentUser((prev) => (prev?.email === email ? prev : { email }));
        authSession.set(SS.email, email);
        if (json.data.isAdmin) authSession.set(SS.admin, "true");
        else authSession.remove(SS.admin);
      })
      .catch(() => { /* ignore */ });
    return () => setMfaSetupRequiredHandler(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, ssoFinishing]);

  const effectiveRoute = useMemo<RouteKey>(() => {
    // OTP 대기 중: login 화면 유지 (LoginView 내부에서 step 전환)
    if (pendingOtpEmail) return "login";
    // 초대 링크: 가입이 끝나 첫 화면으로 옮겨 갈 때까지 가입 화면 유지
    if (route === "invite" && !mfaSetupRequired) return "invite";
    // 미인증: login / forgot-password / invite만 허용
    if (!isAuthenticated) {
      return route === "forgot-password" ? "forgot-password" : "login";
    }
    // 2단계 인증 등록이 먼저 (서버가 등록 전에는 다른 API를 막음 — 비밀번호 변경도 그 뒤)
    if (mfaSetupRequired) return "home";
    // 비밀번호 변경 강제
    if (mustChangePassword && route !== "change-password") return "change-password";
    return route;
  }, [isAuthenticated, mfaSetupRequired, mustChangePassword, pendingOtpEmail, route]);

  /** 관리자 메뉴의 "앱으로 돌아가기"가 갈 곳 — 관리자에 들어오기 전에 보던 화면 */
  const lastAppHash = useRef("#home");

  useEffect(() => {
    // 화면과 주소를 맞춘다. 모듈·관리자·설정은 하위 경로를 남긴다 (#ledger/import, #admin/backup).
    const keepsSubRoute = getModuleView(effectiveRoute) !== null || ["admin", "settings", "invite"].includes(effectiveRoute);
    const expectedHash = keepsSubRoute && subRoute ? `#${effectiveRoute}/${subRoute}` : `#${effectiveRoute}`;
    if (canStoreRedirectTarget(effectiveRoute) && effectiveRoute !== "admin") lastAppHash.current = expectedHash;
    if (window.location.hash === expectedHash) return;
    if (route === effectiveRoute) {
      // 예전 주소(#admin/tunnel 등)를 지금 주소로 — 뒤로 가기가 예전 주소로 돌아와 맴돌지 않게 그 자리를 바꾼다
      window.history.replaceState(null, "", expectedHash);
    } else {
      // 로그인·2단계 인증 같은 가드로 다른 화면이 됐을 때
      window.location.hash = expectedHash;
    }
  }, [effectiveRoute, route, subRoute]);

  const navigate = (nextRoute: RouteKey, nextSub = "") => {
    setRoute(nextRoute);
    setSubRoute(nextSub);
    const hash = nextSub ? `#${nextRoute}/${nextSub}` : `#${nextRoute}`;
    if (window.location.hash.startsWith("#invite")) {
      // 초대 토큰이 방문 기록에 남지 않게 그 자리를 새 주소로 바꾼다
      window.history.replaceState(null, "", hash);
      return;
    }
    window.location.hash = hash;
  };

  const ActiveModuleView = getModuleView(effectiveRoute);
  const settingsTab = toSettingsTab(subRoute);
  /** 서버 값을 아직 못 받았으면 지금 화면에 쓰는 값으로 */
  const shownPrefs: ServerPrefs = prefs ?? { language: "ko", timezone: null, currency: null, ...look, startupRoute, moduleOrder: null, saved: false };

  // 싱글 사인온 결과는 설정 화면(또는 2단계 인증 등록)에서만 보인다 — 떠나면 지운다
  useEffect(() => {
    if (effectiveRoute !== "settings" && !mfaSetupRequired) setSsoNotice(null);
  }, [effectiveRoute, mfaSetupRequired]);

  // 서버 개인 설정을 화면에 반영 (언어·시간대·표시 통화·테마·첫 화면)
  const showPrefs = async (next: ServerPrefs): Promise<void> => {
    setPrefs(next);
    setDisplayPrefs({ language: next.language, timezone: next.timezone, currency: next.currency });
    handleLookChange({ theme: next.theme ?? "system", themeName: next.themeName ?? "fieldstack" });
    await changeLanguage(next.language);
  };

  // 설정 화면에서 고른 것을 바로 저장 — 그 화면을 떠나도 이어지게 여기에 둔다
  const prefsHandlers = {
    onChange: (next: ServerPrefs) => void showPrefs(next),
    onFailed: (error: Error) => toast({ variant: "error", message: t("settings.saveFailed", { error: error.message }) }),
  };
  const latestPrefsHandlers = useRef(prefsHandlers);
  latestPrefsHandlers.current = prefsHandlers;
  const prefsSaverRef = useRef<PrefsSaver<ServerPrefs, PrefsPatch> | null>(null);
  prefsSaverRef.current ??= new PrefsSaver<ServerPrefs, PrefsPatch>({
    save: savePrefs,
    onChange: (next) => latestPrefsHandlers.current.onChange(next),
    onFailed: (error) => latestPrefsHandlers.current.onFailed(error),
  });
  const prefsSaver = prefsSaverRef.current;

  /**
   * 로그인 직후·새로 고침 뒤: 서버 개인 설정을 불러온다.
   * - 개인 언어를 아직 아무도 정하지 않았으면(새 사용자·관리자가 만든 계정·초대 계정의 첫 로그인)
   *   이 브라우저 언어로 한 번 맞춘다. 본인이 고른 언어는 바꾸지 않는다 (서버가 확인).
   * - 서버에 저장한 적이 없으면(예전 버전 사용자) 이 브라우저에 남은 테마·첫 화면 값을 한 번 서버로 옮긴다.
   * 맞추기·옮기기가 실패해도(예: 2단계 인증 등록 전) 불러온 설정은 그대로 쓴다. 실패해도 로그인은 그대로.
   */
  const loadServerPrefs = async (): Promise<ServerPrefs | null> => {
    let next: ServerPrefs;
    try {
      next = await fetchPrefs();
    } catch {
      return null;
    }
    if (next.languageSource === null) {
      try { next = await detectLanguage(browserLanguages()); } catch { /* ignore */ }
    }
    if (!next.saved) {
      let legacyTheme: string | undefined;
      let legacyStartup: string | undefined;
      try {
        legacyTheme = localStorage.getItem("fs_theme") ?? undefined;
        legacyStartup = localStorage.getItem(LS.startupRoute) ?? undefined;
      } catch { /* ignore */ }
      try {
        next = (await migrateLocalPrefs({ theme: legacyTheme, startupRoute: legacyStartup })).prefs;
        try { localStorage.removeItem(LS.startupRoute); } catch { /* ignore */ }
      } catch { /* ignore */ }
    }
    prefsSaver.setSaved(next);
    try { await showPrefs(next); } catch { /* ignore */ }
    return next;
  };

  // 안 읽은 알림 수 (메뉴 표시) — 로그인해 있는 동안 1분마다·화면을 다시 볼 때
  const refreshUnread = async (): Promise<void> => {
    try {
      const res = await apiFetch("/core/notifications/unread-count");
      const json = (await res.json()) as { success: boolean; data?: { total: number } };
      if (json.success && json.data) setUnreadCount(json.data.total);
    } catch { /* ignore */ }
  };

  useEffect(() => {
    if (!isAuthenticated || ssoFinishing) return;
    void refreshUnread();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshUnread();
    }, 60_000);
    const onVisible = () => { if (document.visibilityState === "visible") void refreshUnread(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, route, ssoFinishing]);

  // 새로 고침으로 세션이 이어질 때도 개인 설정을 불러온다
  useEffect(() => {
    if (!isAuthenticated || ssoFinishing || prefs !== null) return;
    const chooseRoute = openedWithoutRoute.current;
    openedWithoutRoute.current = false; // 앱을 연 뒤 한 번만
    void loadServerPrefs().then((loaded) => {
      const target = loaded?.startupRoute ?? "home";
      // 그사이 다른 화면으로 옮겼거나 로그아웃했으면 그대로 둔다
      if (chooseRoute && target !== "home" && window.location.hash === "#home") navigate(target);
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, ssoFinishing]);

  // ── 로그인 성공 시 공통 처리 ─────────────────────────────────
  const handleLoginSuccess = (
    email: string,
    isAdmin: boolean,
    isTempPassword: boolean,
    needsMfaSetup = false,
  ) => {
    setLoginError(null);
    setSsoError(null);
    setLoginAttempts(0);
    setLoginLockedUntil(null);
    setSessionExpired(false);
    setIsAuthenticated(true);
    setIsAdmin(isAdmin);
    if (isAdmin) authSession.set(SS.admin, "true");
    setCurrentUser({ email });
    authSession.set(SS.auth, "true");
    authSession.set(SS.email, email);
    markMfaSetupRequired(needsMfaSetup);

    if (isTempPassword) {
      setMustChangePassword(true);
      authSession.set(SS.mustChangePw, "true");
      navigate("change-password");
      return;
    }

    setNotice(t("app.notice.signedIn"));
    try {
      if (localStorage.getItem(LS.firstVisitShown) !== "true") setIsFirstVisit(true);
    } catch { /* ignore */ }

    // 화면 이동 전에 서버 개인 설정(언어 등)을 먼저 반영해 en → ko 깜빡임을 줄인다.
    void loadServerPrefs().then((loaded) => {
      const target = redirectAfterLogin ?? loaded?.startupRoute ?? startupRoute;
      setRedirectAfterLogin(null);
      navigate(target);
    });
  };

  // Auth handlers
  const onLogin = async (event: FormEvent<HTMLFormElement>, remember: boolean) => {
    event.preventDefault();
    if (isLocked) return;

    const formData = new FormData(event.currentTarget);
    const email = (formData.get("email") as string | null) ?? "";
    const password = (formData.get("password") as string | null) ?? "";
    await performLogin(email, password, remember);
  };

  /** 로그인 폼과 회원가입 직후 자동 로그인이 함께 쓴다. 들어갔거나 2단계 인증 코드를 기다리면 true */
  const performLogin = async (email: string, password: string, remember = false): Promise<boolean> => {
    try {
      type LoginResponse = {
        success: boolean;
        error?: string;
        data?: {
          type: "session";
          tokens: { accessToken: string; refreshToken: string };
          isTempPassword: boolean;
          isAdmin: boolean;
          mfaSetupRequired?: boolean;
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
        body: JSON.stringify({ email, password, remember }),
      });
      const json = await res.json() as LoginResponse & { code?: string; hosts?: string[] };

      if (res.status === 429) {
        setLoginLockedUntil(Date.now() + (json.retryAfterSeconds ?? 60) * 1000);
        setLoginError(null);
        return false;
      }
      if (json.code === "PASSWORD_LOGIN_DISABLED") {
        setLoginError(t('login.errors.passwordLoginDisabled'));
        return false;
      }
      if (json.code === "PASSKEY_REQUIRED") {
        // 비밀번호는 맞았지만 2단계 인증이 패스키뿐인 계정 (2단계 인증 요구가 켜져 있음)
        setLoginError(t('login.errors.passkeyRequired', { hosts: (json.hosts ?? []).join(", ") }));
        return false;
      }
      if (json.code === "OIDC_REQUIRED") {
        // 위와 같지만 2단계 인증이 (관리자가 인정한) 싱글 사인온뿐인 계정
        setLoginError(t('login.errors.ssoRequired'));
        return false;
      }
      if (!res.ok || !json.success) {
        setLoginAttempts(loginAttempts + 1);
        setLoginError(t('login.errors.invalidCredentials'));
        return false;
      }

      const data = json.data!;

      if (data.type === "totp_required") {
        setLoginError(null);
        setLoginAttempts(0);
        setPendingOtpEmail(email);
        setPendingChallengeId(data.challengeId);
        setPendingRemember(remember);
        setOtpApiError(null);
        return true;
      }

      // type === "session"
      authSession.start(data.tokens, remember);
      handleLoginSuccess(email, data.isAdmin, data.isTempPassword, data.mfaSetupRequired === true);
      return true;
    } catch {
      setLoginError(t('login.errors.serverError'));
      return false;
    }
  };

  const onPasskeySignedIn = (session: PasskeySession, remember = false) => {
    authSession.start(session.tokens, remember);
    handleLoginSuccess(session.email, session.isAdmin, session.isTempPassword);
  };

  /** 연결·본인 확인에서 돌아옴: 서버가 준 토큰으로 갔다 오기 전의 로그인을 이어 간다 (이 탭에 남은 값은 예전 것일 수 있음) */
  const resumeLogin = (login: SsoLogin) => {
    authSession.resume(login.tokens, login.remember);
    authSession.set(SS.auth, "true");
    authSession.set(SS.email, login.email);
    if (login.isAdmin) authSession.set(SS.admin, "true");
    else authSession.remove(SS.admin);
    if (login.isTempPassword) authSession.set(SS.mustChangePw, "true");
    else authSession.remove(SS.mustChangePw);
    markMfaSetupRequired(login.mfaSetupRequired);
    setIsAuthenticated(true);
    setIsAdmin(login.isAdmin);
    setCurrentUser({ email: login.email });
    setMustChangePassword(login.isTempPassword);
    // 로그인하지 않은 것으로 열렸으면 로그인 화면에 있다
    if (getRouteFromHash(window.location.hash) === "login") navigate("home");
  };

  // 싱글 사인온에서 돌아왔을 때 — 앱을 연 뒤 한 번만
  useEffect(() => {
    if (ssoReturn === null) return;
    void (async () => {
      const result = await finishSso(t, ssoReturn, authSession.get("fs_token"));
      setSsoFinishing(false);
      /** 개인 설정(2단계 인증 등록 중이면 그 화면)에 결과를 보여 준다 */
      const backToSettings = (next: SsoNotice) => {
        setSsoNotice(next);
        openSettings("account");
      };
      if (!result.ok) {
        if (isAuthenticated) backToSettings({ ok: false, text: result.error });
        else setSsoError(result.error);
        return;
      }
      const data = result.value;
      switch (data.type) {
        case "session":
          authSession.start(data.tokens, data.remember);
          handleLoginSuccess(data.email, data.isAdmin, data.isTempPassword, data.mfaSetupRequired);
          break;
        case "totp_required":
          setPendingOtpEmail(data.email);
          setPendingChallengeId(data.challengeId);
          setPendingRemember(data.remember);
          break;
        case "linked":
          resumeLogin(data.login);
          backToSettings({ ok: true, text: t("sso.linked") });
          break;
        case "confirmed":
          resumeLogin(data.login);
          setIdentityGrant({ token: data.token, expiresAt: data.expiresAt });
          backToSettings({ ok: true, text: t("sso.confirmed") });
          break;
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPasswordChanged = (revokedSessions: number) => {
    const forced = mustChangePassword;
    setMustChangePassword(false);
    authSession.remove(SS.mustChangePw);
    setNotice(
      revokedSessions > 0
        ? t("app.notice.passwordChangedRevoked", { count: revokedSessions })
        : t("app.notice.passwordChanged"),
    );
    if (forced) navigate("home");
    else openSettings("account");
  };

  const onOtpVerified = async (code: string) => {
    if (!pendingOtpEmail) return;
    const email = pendingOtpEmail;

    if (!pendingChallengeId) return;
    try {
      type TotpResponse = {
        success: boolean;
        error?: string;
        data?: { accessToken: string; refreshToken: string; isTempPassword: boolean; isAdmin?: boolean };
      };
      const res = await fetch("/auth/totp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId: pendingChallengeId, code, remember: pendingRemember }),
      });
      const json = await res.json() as TotpResponse;

      if (res.status === 429) {
        setOtpApiError(t("app.otp.tooMany"));
        return;
      }
      if (!res.ok || !json.success) {
        setOtpApiError(t("app.otp.wrong"));
        return;
      }

      setOtpApiError(null);
      authSession.start(json.data!, pendingRemember);
      setPendingOtpEmail(null);
      setPendingChallengeId(null);
      // 2단계 인증으로 들어온 관리자도 관리자로 (예전에는 늘 일반 사용자로 들어가던 버그)
      handleLoginSuccess(email, json.data!.isAdmin === true, json.data!.isTempPassword);
      setNotice(t("app.notice.otpDone"));
    } catch {
      setOtpApiError(t("app.serverError"));
    }
  };

  const onOtpCancel = () => {
    setPendingOtpEmail(null);
    setPendingChallengeId(null);
    setOtpApiError(null);
    navigate("login");
  };

  const onLogout = (expired = false) => {
    // 토큰이 있으면 서버 세션 폐기 (실패해도 로컬 상태는 초기화)
    for (const token of authSession.accessTokens()) {
      fetch("/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => { /* ignore */ });
    }
    leaveSession(expired);
  };

  /** 화면의 로그인 상태를 비우고 로그인 화면으로 (서버 세션은 건드리지 않음) */
  const leaveSession = (expired: boolean) => {
    authSession.end();
    setIsAuthenticated(false);
    setIsAdmin(false);
    setCurrentUser(null);
    setDisplayName(null);
    clearAdminPinGrant();
    setIdentityGrant(null);
    setSsoNotice(null);
    pinPrompt?.resolve(false);
    setPinPrompt(null);
    setMfaSetupRequired(false);
    setMustChangePassword(false);
    setLoginError(null);
    setLoginAttempts(0);
    setLoginLockedUntil(null);
    setSessionExpired(expired);
    setNotice(expired ? "" : t("app.notice.signedOut"));
    // 이 사람의 개인 설정 캐시·알림 수를 지우고, 서비스 워커에 앱 껍데기 말고 남은 캐시가 있으면 지운다
    setPrefs(null);
    prefsSaver.reset();
    setUnreadCount(0);
    clearDisplayPrefsCache();
    void purgePrivateCaches();
    navigate("login");
  };

  const openSettings = (tab: SettingsTab = "general") => navigate("settings", settingsSubRoute(tab));

  const updateBanner = applyUpdate ? (
    <div className="shell-update-banner" role="status">
      <p>{t("app.update.available")}</p>
      <button type="button" className="fs-btn fs-btn-primary fs-btn-sm" onClick={() => applyUpdate()}>
        {t("app.update.reload")}
      </button>
    </div>
  ) : null;

  if (ssoFinishing) {
    return (
      <main className="auth-shell" aria-busy="true">
        <p role="status">
          <span className="setup-spinner" style={{ width: 24, height: 24, borderWidth: 3 }} aria-hidden="true" />{" "}
          {t("sso.finishing")}
        </p>
      </main>
    );
  }

  // Login page (no shell) — OTP step도 이 안에서 처리
  if (effectiveRoute === "login" || effectiveRoute === "invite") {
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
            inviteToken={effectiveRoute === "invite" ? subRoute : null}
            onLeaveInvite={() => navigate("login")}
            onSignedUp={performLogin}
            onPasskeySignedIn={onPasskeySignedIn}
            ssoError={ssoError}
            ssoReturnTo={redirectAfterLogin ? `#${redirectAfterLogin}` : "#login"}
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
          setNotice(t("app.notice.passwordRecovered"));
          navigate("login");
        }}
      />
    );
  }

  // 2단계 인증 등록 강제 (shell 없이 전체 화면)
  if (mfaSetupRequired) {
    return (
      <TotpSetupRequiredView
        ssoNotice={ssoNotice}
        onDone={() => {
          markMfaSetupRequired(false);
          setNotice(t("app.notice.totpEnrolled"));
          if (mustChangePassword) navigate("change-password");
        }}
        onLogout={() => onLogout()}
      />
    );
  }

  // 비밀번호 강제 변경 (shell 없이 전체 화면)
  if (effectiveRoute === "change-password") {
    return (
      <ChangePasswordView
        isFirstLogin={mustChangePassword}
        onChanged={onPasswordChanged}
        onCancel={() => openSettings("account")}
      />
    );
  }

  return (
    <>
      <AppShell
        route={effectiveRoute}
        subRoute={subRoute}
        moduleSubNav={MODULE_SUB_NAV}
        modulesRevision={modulesRevision}
        onModuleOrderSaved={(next) => {
          setPrefs((prev) => prev && { ...prev, moduleOrder: next.moduleOrder });
          setModulesRevision((n) => n + 1);
        }}
        isAdmin={isAdmin}
        currentUser={currentUser}
        displayName={displayName}
        notice={notice}
        unreadCount={unreadCount}
        updateBanner={updateBanner}
        pageWidth={getPageWidth(effectiveRoute)}
        onNavigate={navigate}
        onLeaveAdmin={() => { window.location.hash = lastAppHash.current; }}
        onLogout={onLogout}
      >
        {effectiveRoute === "home" && (
          <HomeView
            isAdmin={isAdmin}
            modulesRevision={modulesRevision}
            unreadCount={unreadCount}
            isFirstVisit={isFirstVisit}
            onDismissFirstVisit={onDismissFirstVisit}
            onOpenSettings={() => openSettings()}
            onNavigateAdmin={() => navigate("admin")}
          />
        )}
        {effectiveRoute === "marketplace" && <MarketplaceView />}
        {effectiveRoute === "notifications" && (
          <NotificationsView
            onUnreadChange={setUnreadCount}
            onOpenSettings={() => openSettings("notifications")}
          />
        )}
        {effectiveRoute === "admin" && (
          <AdminView section={toAdminSection(subRoute)} />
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
        {effectiveRoute === "settings" && (
          <SettingsView
            tab={settingsTab}
            onTabChange={(tab) => {
              setSsoNotice(null);
              setSubRoute(settingsSubRoute(tab)); // 주소는 그 자리에서 바뀐다 (탭마다 뒤로 가기가 쌓이지 않게)
            }}
            prefs={shownPrefs}
            onChangePrefs={(patch) => {
              if (!prefsSaver.ready) prefsSaver.setSaved(shownPrefs);
              return prefsSaver.push(patch);
            }}
            modulesRevision={modulesRevision}
            onModulesChanged={() => setModulesRevision((n) => n + 1)}
            account={{ email: currentUser?.email ?? "", name: displayName, isAdmin }}
            onChangePassword={() => navigate("change-password")}
            ssoNotice={ssoNotice}
          />
        )}
      </AppShell>
      {pinPrompt && (
        <div className="admin-pin-layer">
          <AdminPinModal
            mode={pinPrompt.pinSet ? "verify" : "setup"}
            onVerified={() => closePinPrompt(true)}
            onClose={() => closePinPrompt(false)}
          />
        </div>
      )}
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
  const [justInstalled, setJustInstalled] = useState(false);

  const apply = (status: ServerStatus) => {
    applyServerDefaultLanguage(status.defaultLanguage);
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

  /** 설치를 마친 응답으로 받은 세션으로 바로 메인 화면에 (토큰은 주소에 넣지 않는다) */
  const enterInstalled = (session: FirstSession) => {
    authSession.start(session.tokens, false);
    authSession.set(SS.auth, "true");
    if (session.isAdmin) authSession.set(SS.admin, "true");
    authSession.set(SS.email, session.email);
    window.history.replaceState(null, "", "#home");
    setJustInstalled(true);
    setView("done");
  };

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
    return <SetupWizardView onInstalled={enterInstalled} />;
  }

  return <App justInstalled={justInstalled} />;
}

// ─── Bootstrap ────────────────────────────────────────────────
console.log("Fieldstack Web bootstrap initialized");

const appRootElement = document.querySelector<HTMLDivElement>("#app");
if (appRootElement === null) {
  throw new Error("App root element '#app' was not found.");
}

createRoot(appRootElement).render(
  // 알림(Toast)은 로그인·설치 화면에서도 띄울 수 있게 맨 바깥에 한 번만 둔다
  <ToastProvider>
    <AppRoot />
  </ToastProvider>,
);
