import { useState, useEffect, useCallback, useRef, type ChangeEvent, type FormEvent } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { Button, Checkbox, FormField, Icon, Input, Modal, PinInput, Select, type IconName } from "@fieldstack/controls";
import { ADMIN_PIN_POLICY, checkNewAdminPin, isEasyAdminPin } from "@fieldstack/core/browser";

import "../styles/admin.css";

import { apiFetch, authSession } from "../lib/apiFetch";
import { copyText } from "../lib/copyText";
import { formatDate } from "../lib/displayPrefs";
import { AdminAuditPanel } from "./AdminAuditPanel";
import { AdminBackupPanel } from "./AdminBackupPanel";
import { AdminInvitesPanel } from "./AdminInvitesPanel";
import { AdminSecurityPanel } from "./AdminSecurityPanel";
import { AdminStatusPanel } from "./AdminStatusPanel";
import { AdminStoragePanel } from "./AdminStoragePanel";


// 초기화 플로우 단계
type ResetPhase =
  | "idle"
  | "p-confirm"   // 부분 초기화 확인 (실행하면 서버가 관리자 PIN을 물음)
  | "p-done"      // 부분 초기화 완료
  | "f-confirm-1" // 완전 초기화 1차 확인
  | "f-confirm-2" // 완전 초기화 2차 경고 (실행하면 서버가 관리자 PIN을 물음)
  | "f-done";     // 완전 초기화 완료 (설치 화면으로 돌아감)

interface ModuleInfo {
  name: string;
  basePath: string;
  version: string;
  dependencies: string[];
}

interface AdminUser {
  id: string;
  email: string;
  /** 가입할 때 본인이 적은 이름 */
  displayName?: string | null;
  isAdmin: boolean;
  isActive: boolean;
  isTempPassword: boolean;
  /** 스스로 가입해 이메일을 확인하지 않은 계정이면 false (5부 F5) */
  emailVerified?: boolean;
  totpEnabled?: boolean;
  passkeyCount?: number;
  /** 싱글 사인온 계정을 연결했는지 */
  oidcLinked?: boolean;
  createdAt: string;
}

// 관리자 PIN이 필요한 작업에서 PIN 창을 닫으면 서버 답이 403 PIN_REQUIRED로 그대로 온다

function pinAwareError(t: TFunction, json: { code?: string; error?: unknown }, fallback: string): string {
  if (json.code === "PIN_REQUIRED") return t("admin.pinCancelled");
  if (json.code === "LAST_LOGIN_METHOD") return t("adminSecurity.lastLoginMethod");
  return typeof json.error === "string" && json.error ? json.error : fallback;
}

type UsersSubTab = "list" | "invites";

interface AdminViewProps {
  /** 주소의 하위 경로 (#admin/backup → "backup") — 알림의 "열기"가 바로 그 화면으로 */
  section?: string;
}

const ADMIN_SECTIONS: { id: string; icon: IconName }[] = [
  { id: "overview", icon: "activity" },
  { id: "storage",  icon: "hard-drive" },
  { id: "backup",   icon: "database-backup" },
  { id: "users",    icon: "users" },
  { id: "modules",  icon: "blocks" },
  { id: "tunnel",   icon: "waypoints" },
  { id: "system",   icon: "rotate-ccw" },
  { id: "security", icon: "lock-keyhole" },
  { id: "audit",    icon: "scroll-text" },
];

type TunnelMode = "quick" | "named";
type ActiveSection = "overview" | "storage" | "backup" | "users" | "modules" | "tunnel" | "system" | "security" | "audit";

const SECTION_IDS: readonly string[] = ADMIN_SECTIONS.map((s) => s.id);

export function AdminView({ section = "" }: AdminViewProps) {
  const { t } = useTranslation();
  const [activeSection, setActiveSection] = useState<ActiveSection>(
    () => (SECTION_IDS.includes(section) ? (section as ActiveSection) : "overview"),
  );
  useEffect(() => {
    if (SECTION_IDS.includes(section)) setActiveSection(section as ActiveSection);
  }, [section]);

  // 모듈 레지스트리 상태
  const [modules, setModules] = useState<ModuleInfo[]>([]);
  const [modulesLoading, setModulesLoading] = useState(false);
  const [modulesError, setModulesError] = useState<string | null>(null);
  const [reloadMessage, setReloadMessage] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);

  // 사용자 관리 상태
  const [usersSubTab, setUsersSubTab] = useState<UsersSubTab>("list");
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [usersNotice, setUsersNotice] = useState<string | null>(null);

  // 사용자 추가 모달
  const [createOpen, setCreateOpen] = useState(false);
  const [createEmail, setCreateEmail] = useState("");
  const [createIsAdmin, setCreateIsAdmin] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // 비밀번호 설정 토큰 표시 모달 (사용자 추가·토큰 재발급 뒤 한 번만)
  const [tokenEmail, setTokenEmail] = useState<string | null>(null);
  const [passwordToken, setPasswordToken] = useState<string | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);

  // 사용자 삭제 모달
  const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null);
  // 토큰 재발급 — 있는 계정의 비밀번호를 새로 정하게 되므로 서버가 관리자 PIN을 묻는다 (5분 안에 맞혔으면 안 물음)
  // 다른 사용자의 패스키 모두 지우기 (기기를 잃어버렸을 때) — 본인 것은 개인 설정에서
  // 패스키·싱글 사인온 연결 지우기 (창 하나를 함께 씀)
  const [resetKind, setResetKind] = useState<"passkeys" | "oidc">("passkeys");
  const [passkeyTarget, setPasskeyTarget] = useState<AdminUser | null>(null);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [passkeySubmitting, setPasskeySubmitting] = useState(false);
  const [reissueTarget, setReissueTarget] = useState<AdminUser | null>(null);
  const [reissueError, setReissueError] = useState<string | null>(null);
  const [reissueSubmitting, setReissueSubmitting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);

  // 감사 로그 필터

  // PIN 변경 폼
  const [currentPin, setCurrentPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [pinError, setPinError] = useState("");
  const [pinSuccess, setPinSuccess] = useState(false);

  // 터널
  const [tunnelRunning, setTunnelRunning] = useState(false);
  const [tunnelUrl, setTunnelUrl] = useState<string | null>(null);
  const [tunnelMode, setTunnelMode] = useState<TunnelMode>("quick");
  const [tunnelToken, setTunnelToken] = useState("");
  // 서버는 저장된 토큰을 돌려주지 않고 있는지만 알려 준다 (토큰 칸을 비워 저장하면 기존 토큰 유지)
  const [tunnelHasToken, setTunnelHasToken] = useState(false);
  const [tunnelLoading, setTunnelLoading] = useState(false);
  const [tunnelError, setTunnelError] = useState<string | null>(null);
  const [tunnelCopied, setTunnelCopied] = useState(false);
  const tunnelCopyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 초기화 플로우
  const [resetPhase, setResetPhase] = useState<ResetPhase>("idle");
  const [resetPinError, setResetPinError] = useState("");
  const [isResetting, setIsResetting] = useState(false);
  const [isPinChanging, setIsPinChanging] = useState(false);

  // 모듈 목록 조회
  const fetchModules = useCallback(async () => {
    setModulesLoading(true);
    setModulesError(null);
    try {
      const res = await apiFetch("/core/modules");
      type Resp = { success: boolean; error?: string; data?: { modules: ModuleInfo[] } };
      const json = await res.json() as Resp;
      if (!res.ok || !json.success) {
        setModulesError(json.error ?? t("admin.err.modulesLoad"));
        return;
      }
      setModules(json.data?.modules ?? []);
    } catch {
      setModulesError(t("admin.err.server"));
    } finally {
      setModulesLoading(false);
    }
  }, []);

  // 모듈 섹션 진입 시 목록 로드
  useEffect(() => {
    if (activeSection === "modules") {
      void fetchModules();
    }
  }, [activeSection, fetchModules]);

  // 사용자 목록 조회
  const fetchUsers = useCallback(async () => {
    setUsersLoading(true);
    setUsersError(null);
    try {
      const res = await apiFetch("/admin/users");
      type Resp = { success: boolean; error?: string; data?: { users: AdminUser[] } };
      const json = await res.json() as Resp;
      if (!res.ok || !json.success) {
        setUsersError(json.error ?? t("admin.err.usersLoad"));
        return;
      }
      setUsers(json.data?.users ?? []);
    } catch {
      setUsersError(t("admin.err.server"));
    } finally {
      setUsersLoading(false);
    }
  }, []);

  // 사용자 섹션 진입 시 + 서브탭 전환 시 데이터 로드
  useEffect(() => {
    if (activeSection === "users" && usersSubTab === "list") void fetchUsers();
  }, [activeSection, usersSubTab, fetchUsers]);

  // 터널 섹션 진입 시 상태 로드
  useEffect(() => {
    if (activeSection !== "tunnel") return;
    void (async () => {
      try {
        const [statusRes, configRes] = await Promise.all([
          apiFetch("/admin/tunnel/status"),
          apiFetch("/admin/tunnel/config"),
        ]);
        type StatusResp = { success: boolean; data: { running: boolean; url: string | null; mode: TunnelMode | null } };
        type ConfigResp = { success: boolean; data: { mode: TunnelMode; token: string; hasToken?: boolean } };
        const status = await statusRes.json() as StatusResp;
        const config = await configRes.json() as ConfigResp;
        if (status.success) {
          setTunnelRunning(status.data.running);
          setTunnelUrl(status.data.url);
        }
        if (config.success) {
          setTunnelMode(config.data.mode);
          setTunnelToken("");
          setTunnelHasToken(config.data.hasToken ?? Boolean(config.data.token));
        }
      } catch { /* 무시 */ }
    })();
  }, [activeSection]);

  const handleTunnelSaveConfig = async () => {
    await apiFetch("/admin/tunnel/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      // 토큰 칸이 비어 있으면 보내지 않음 → 서버가 저장된 토큰을 그대로 둔다
      body: JSON.stringify(tunnelToken ? { mode: tunnelMode, token: tunnelToken } : { mode: tunnelMode }),
    });
    if (tunnelToken) setTunnelHasToken(true);
    setTunnelToken("");
  };

  const handleTunnelStart = async () => {
    setTunnelLoading(true);
    setTunnelError(null);
    try {
      await handleTunnelSaveConfig();
      const res = await apiFetch("/admin/tunnel/start", { method: "POST" });
      type Resp = { success: boolean; data?: { url: string }; error?: string };
      const json = await res.json() as Resp;
      if (!json.success) { setTunnelError(json.error ?? t("admin.err.tunnelStart")); return; }
      setTunnelRunning(true);
      setTunnelUrl(json.data?.url ?? null);
    } catch {
      setTunnelError(t("admin.err.server"));
    } finally {
      setTunnelLoading(false);
    }
  };

  const handleTunnelStop = async () => {
    setTunnelLoading(true);
    setTunnelError(null);
    try {
      await apiFetch("/admin/tunnel/stop", { method: "POST" });
      setTunnelRunning(false);
      setTunnelUrl(null);
    } catch {
      setTunnelError(t("admin.err.server"));
    } finally {
      setTunnelLoading(false);
    }
  };

  const handleTunnelCopy = () => {
    if (!tunnelUrl) return;
    const doCopy = async () => {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(tunnelUrl);
      } else {
        // HTTP 또는 IP 주소 접근 시 fallback
        const el = document.createElement('textarea');
        el.value = tunnelUrl;
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        document.execCommand('copy');
        document.body.removeChild(el);
      }
      setTunnelCopied(true);
      if (tunnelCopyTimer.current) clearTimeout(tunnelCopyTimer.current);
      tunnelCopyTimer.current = setTimeout(() => setTunnelCopied(false), 2000);
    };
    void doCopy();
  };

  const handleModuleReload = async () => {
    setReloading(true);
    setReloadMessage(null);
    try {
      const res = await apiFetch("/core/modules/reload", { method: "POST" });
      type Resp = { success: boolean; error?: string; data?: { message: string } };
      const json = await res.json() as Resp;
      if (!res.ok || !json.success) {
        setReloadMessage(t("admin.modules.reloadError", { error: json.error ?? t("admin.modules.reloadFailed") }));
        return;
      }
      setReloadMessage(json.data?.message ?? t("admin.modules.reloadDone"));
      void fetchModules();
    } catch {
      setReloadMessage(t("admin.err.server"));
    } finally {
      setReloading(false);
    }
  };

  const resetPinForm = () => {
    setCurrentPin("");
    setNewPin("");
    setConfirmPin("");
    setPinError("");
    setPinSuccess(false);
  };

  const resetResetFlow = () => {
    setResetPhase("idle");
    setResetPinError("");
  };

  // ── 사용자 관리 핸들러 ─────────────────────────────────────────

  const showPasswordToken = (email: string, token: string) => {
    setTokenEmail(email);
    setPasswordToken(token);
    setTokenCopied(false);
  };

  const closePasswordToken = () => {
    setTokenEmail(null);
    setPasswordToken(null);
    setTokenCopied(false);
  };

  const closeCreate = () => {
    setCreateOpen(false);
    setCreateEmail("");
    setCreateIsAdmin(false);
    setCreateError(null);
  };

  const closeReissue = () => {
    setReissueTarget(null);
    setReissueError(null);
  };

  const closeDelete = () => {
    setDeleteTarget(null);
    setDeleteError(null);
  };

  const readPasswordToken = (data: Record<string, unknown>): string | null => {
    const token = data["passwordToken"];
    return typeof token === "string" && token.length > 0 ? token : null;
  };

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (createSubmitting) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(createEmail)) {
      setCreateError(t("admin.err.invalidEmail"));
      return;
    }
    setCreateSubmitting(true);
    setCreateError(null);
    try {
      const res = await apiFetch("/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: createEmail.trim(),
          isAdmin: createIsAdmin,
        }),
      });
      type Resp = { success: boolean; code?: string; error?: string; data?: Record<string, unknown> };
      const json = await res.json() as Resp;
      if (!res.ok || !json.success || !json.data) {
        setCreateError(pinAwareError(t, json, t("admin.err.createFailed")));
        return;
      }
      const token = readPasswordToken(json.data);
      if (!token) {
        setCreateError(t("admin.err.tokenFormat"));
        return;
      }
      const email = typeof json.data["email"] === "string"
        ? json.data["email"]
        : createEmail.trim();
      closeCreate();
      showPasswordToken(email, token);
      void fetchUsers();
    } catch {
      setCreateError(t("admin.err.server"));
    } finally {
      setCreateSubmitting(false);
    }
  };

  const handleToggleActive = async (user: AdminUser) => {
    setUsersNotice(null);
    try {
      const res = await apiFetch(`/admin/users/${user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !user.isActive }),
      });
      const json = await res.json() as { success: boolean; code?: string; error?: string };
      if (!res.ok || !json.success) {
        setUsersNotice(pinAwareError(t, json, t("admin.err.changeFailed")));
        return;
      }
      void fetchUsers();
    } catch {
      setUsersNotice(t("admin.err.server"));
    }
  };

  const handleToggleAdmin = async (user: AdminUser) => {
    setUsersNotice(null);
    try {
      const res = await apiFetch(`/admin/users/${user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isAdmin: !user.isAdmin }),
      });
      const json = await res.json() as { success: boolean; code?: string; error?: string };
      if (!res.ok || !json.success) {
        setUsersNotice(pinAwareError(t, json, t("admin.err.changeFailed")));
        return;
      }
      void fetchUsers();
    } catch {
      setUsersNotice(t("admin.err.server"));
    }
  };

  const handleReissueSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const user = reissueTarget;
    if (!user || reissueSubmitting) return;
    setUsersNotice(null);
    setReissueSubmitting(true);
    setReissueError(null);
    try {
      const res = await apiFetch(`/admin/users/${user.id}/password-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      type Resp = { success: boolean; code?: string; error?: string; data?: Record<string, unknown> };
      const json = await res.json() as Resp;
      if (!res.ok || !json.success || !json.data) {
        setReissueError(pinAwareError(t, json, t("admin.err.tokenFailed")));
        return;
      }
      const token = readPasswordToken(json.data);
      if (!token) {
        setReissueError(t("admin.err.tokenFormat"));
        return;
      }
      closeReissue();
      showPasswordToken(user.email, token);
    } catch {
      setReissueError(t("admin.err.server"));
    } finally {
      setReissueSubmitting(false);
    }
  };

  const closePasskeyReset = () => {
    setPasskeyTarget(null);
    setPasskeyError(null);
  };

  const handlePasskeyResetSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!passkeyTarget || passkeySubmitting) return;
    setPasskeySubmitting(true);
    setPasskeyError(null);
    try {
      const res = await apiFetch(`/admin/users/${passkeyTarget.id}/${resetKind}`, { method: "DELETE" });
      const json = await res.json() as { success: boolean; code?: string; error?: string };
      if (!res.ok || !json.success) {
        setPasskeyError(pinAwareError(t, json, t("admin.err.changeFailed")));
        return;
      }
      closePasskeyReset();
      void fetchUsers();
    } catch {
      setPasskeyError(t("admin.err.server"));
    } finally {
      setPasskeySubmitting(false);
    }
  };

  const handleDeleteSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!deleteTarget || deleteSubmitting) return;
    setDeleteSubmitting(true);
    setDeleteError(null);
    try {
      const res = await apiFetch(`/admin/users/${deleteTarget.id}`, { method: "DELETE" });
      const json = await res.json() as { success: boolean; code?: string; error?: string };
      if (!res.ok || !json.success) {
        setDeleteError(pinAwareError(t, json, t("admin.err.deleteFailed")));
        return;
      }
      closeDelete();
      void fetchUsers();
    } catch {
      setDeleteError(t("admin.err.server"));
    } finally {
      setDeleteSubmitting(false);
    }
  };

  const handleCopyToken = () => {
    if (passwordToken) void copyText(passwordToken).then(() => setTokenCopied(true));
  };

  const handleSectionClick = (id: string) => {
    const next = id as ActiveSection;
    setActiveSection(next);
    // 주소도 맞춰 둔다 (새로 고침·알림 링크와 같은 모양)
    if (window.location.hash !== `#admin/${next}`) window.location.hash = `admin/${next}`;
    if (next !== "security") resetPinForm();
    if (next !== "system") resetResetFlow();
  };

  const handlePartialResetSubmit = async () => {
    if (isResetting) return;
    setIsResetting(true);
    setResetPinError("");
    try {
      const res = await apiFetch("/admin/partial-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const json = await res.json() as { success: boolean; code?: string; error?: string };
      if (!res.ok || !json.success) {
        setResetPinError(pinAwareError(t, json, t("admin.err.resetFailed")));
        return;
      }
      setResetPhase("p-done");
    } catch {
      setResetPinError(t("admin.err.server"));
    } finally {
      setIsResetting(false);
    }
  };

  const handleFactoryResetSubmit = async () => {
    if (isResetting) return;
    setIsResetting(true);
    setResetPinError("");
    try {
      const res = await apiFetch("/admin/factory-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const json = await res.json() as { success: boolean; code?: string; error?: string };
      if (!res.ok || !json.success) {
        setResetPinError(pinAwareError(t, json, t("admin.err.resetFailed")));
        return;
      }
      setResetPhase("f-done");
      // 서버가 같은 프로세스에서 설치 모드로 바뀐다 — 로그인 정보를 지우고 처음 화면으로
      setTimeout(() => {
        authSession.end();
        try { sessionStorage.clear(); } catch { /* ignore */ }
        window.location.href = "/";
      }, 2000);
    } catch {
      setResetPinError(t("admin.err.server"));
    } finally {
      setIsResetting(false);
    }
  };

  const handlePinChange = async (e: FormEvent) => {
    e.preventDefault();
    if (isPinChanging) return;
    const newPinProblem = checkNewAdminPin(newPin);
    if (newPinProblem === "format") { setPinError(t("adminPin.format", { min: ADMIN_PIN_POLICY.minLength, max: ADMIN_PIN_POLICY.maxLength })); return; }
    if (newPinProblem === "easy") { setPinError(t("adminPin.easy")); return; }
    if (newPin !== confirmPin) { setPinError(t("admin.pin.mismatch")); setConfirmPin(""); return; }
    setIsPinChanging(true);
    setPinError("");
    try {
      const res = await apiFetch("/admin/change-pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPin, newPin }),
      });
      const json = await res.json() as { success: boolean; error?: string };
      if (!res.ok || !json.success) {
        setPinError(json.error ?? t("admin.pin.changeFailed"));
        setCurrentPin("");
        return;
      }
      setPinSuccess(true);
    } catch {
      setPinError(t("admin.err.server"));
    } finally {
      setIsPinChanging(false);
    }
  };

  return (
    <div className="admin-page">
      {/* ── 왼쪽 탭 네비게이션 ─────────────────────────────── */}
      <nav className="admin-tabs" aria-label={t("admin.tabsAria")}>
        <p className="admin-tabs-label">{t("admin.tabsLabel")}</p>
        {ADMIN_SECTIONS.map((section) => (
          <button
            key={section.id}
            type="button"
            className="admin-tabs-item"
            aria-current={activeSection === section.id ? "page" : undefined}
            onClick={() => handleSectionClick(section.id)}
          >
            <Icon name={section.icon} />
            <span className="admin-tabs-item-label">{t(`admin.sections.${section.id}`)}</span>
          </button>
        ))}
      </nav>

      {/* ── 오른쪽 콘텐츠 ──────────────────────────────────── */}
      <div className="admin-content">

        {/* 상태 (관리 상태 화면 — 단계 10) */}
        {activeSection === "overview" && <AdminStatusPanel />}

        {/* 저장소 (단계 11) */}
        {activeSection === "storage" && <AdminStoragePanel />}

        {/* 백업·복원 (단계 12) */}
        {activeSection === "backup" && <AdminBackupPanel />}

        {/* 사용자 관리 */}
        {activeSection === "users" && (
          <>
            <div className="admin-content-header">
              <h1 className="admin-content-title">{t("admin.sections.users")}</h1>
              {usersSubTab === "list" && (
                <Button size="sm" variant="primary" type="button" onClick={() => setCreateOpen(true)}>
                  <Icon name="plus" /> {t("admin.users.add")}
                </Button>
              )}
            </div>

            {/* 서브탭 */}
            <div className="admin-subtabs" role="tablist" aria-label={t("admin.users.subtabsAria")}>
              <button
                type="button"
                role="tab"
                aria-selected={usersSubTab === "list"}
                className="admin-subtab"
                onClick={() => setUsersSubTab("list")}
              >
                {t("admin.users.tabList")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={usersSubTab === "invites"}
                className="admin-subtab"
                onClick={() => setUsersSubTab("invites")}
              >
                {t("admin.users.tabInvites")}
              </button>
            </div>

            {/* 사용자 목록 */}
            {usersSubTab === "list" && (
              <>
                {usersNotice && (
                  <p className="admin-inline-notice" role="status">{usersNotice}</p>
                )}
                {usersLoading && (
                  <p style={{ fontSize: "13px", color: "var(--text-muted)" }}>{t("admin.loadingList")}</p>
                )}
                {usersError && (
                  <p style={{ fontSize: "13px", color: "var(--err)" }}>{usersError}</p>
                )}
                {!usersLoading && !usersError && users.length === 0 && (
                  <div className="admin-panel-placeholder">
                    <Icon name="users" size="xl" className="admin-panel-placeholder-icon" />
                    <p className="admin-panel-placeholder-title">{t("admin.users.empty")}</p>
                    <p className="admin-panel-placeholder-desc">{t("admin.users.emptyDesc")}</p>
                  </div>
                )}
                {users.length > 0 && (
                  <div className="admin-table-wrap">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th>{t("admin.users.colEmail")}</th>
                          <th>{t("admin.users.colRole")}</th>
                          <th>{t("admin.users.colStatus")}</th>
                          <th>{t("admin.users.colCreated")}</th>
                          <th aria-label={t("admin.colActions")}></th>
                        </tr>
                      </thead>
                      <tbody>
                        {users.map((u) => (
                          <tr key={u.id}>
                            <td>
                              <div className="admin-table-email">
                                <div>
                                  {u.displayName ?? u.email}
                                  {u.displayName && <p className="admin-table-sub">{u.email}</p>}
                                </div>
                                {u.isTempPassword && (
                                  <span className="admin-table-pill admin-table-pill-warn">{t("admin.users.temp")}</span>
                                )}
                                {u.emailVerified === false && (
                                  <span className="admin-table-pill admin-table-pill-warn" title={t("admin.users.unverifiedTitle")}>
                                    {t("admin.users.unverified")}
                                  </span>
                                )}
                                {u.totpEnabled && (
                                  <span className="admin-table-pill admin-table-pill-ok" title={t("admin.users.totpTitle")}>
                                    {t("admin.users.totp")}
                                  </span>
                                )}
                                {(u.passkeyCount ?? 0) > 0 && (
                                  <span className="admin-table-pill admin-table-pill-ok" title={t("admin.users.passkeysTitle")}>
                                    {t("admin.users.passkeys", { n: u.passkeyCount })}
                                  </span>
                                )}
                                {u.oidcLinked && (
                                  <span className="admin-table-pill admin-table-pill-ok" title={t("admin.users.ssoTitle")}>
                                    {t("admin.users.sso")}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td>
                              <span className={`admin-table-pill ${u.isAdmin ? "admin-table-pill-accent" : ""}`}>
                                {u.isAdmin ? t("admin.users.roleAdmin") : t("admin.users.roleUser")}
                              </span>
                            </td>
                            <td>
                              <span className={`admin-table-pill ${u.isActive ? "admin-table-pill-ok" : "admin-table-pill-err"}`}>
                                {u.isActive ? t("admin.active") : t("admin.inactive")}
                              </span>
                            </td>
                            <td className="admin-table-time">
                              {formatDate(u.createdAt)}
                            </td>
                            <td>
                              <div className="admin-table-actions">
                                <Button size="sm" type="button" onClick={() => void handleToggleActive(u)}>
                                  {u.isActive ? t("admin.deactivate") : t("admin.activate")}
                                </Button>
                                <Button size="sm" type="button" onClick={() => void handleToggleAdmin(u)}>
                                  {u.isAdmin ? t("admin.users.removeAdmin") : t("admin.users.makeAdmin")}
                                </Button>
                                <Button size="sm" type="button" onClick={() => setReissueTarget(u)}>
                                  {t("admin.users.reissue")}
                                </Button>
                                {(u.passkeyCount ?? 0) > 0 && u.email !== authSession.get("fs_email") && (
                                  <Button size="sm" type="button" onClick={() => { setResetKind("passkeys"); setPasskeyTarget(u); }}>
                                    {t("admin.users.resetPasskeys")}
                                  </Button>
                                )}
                                {u.oidcLinked && u.email !== authSession.get("fs_email") && (
                                  <Button size="sm" type="button" onClick={() => { setResetKind("oidc"); setPasskeyTarget(u); }}>
                                    {t("admin.users.resetSso")}
                                  </Button>
                                )}
                                <Button size="sm" variant="danger" type="button" onClick={() => setDeleteTarget(u)}>
                                  {t("admin.delete")}
                                </Button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}

            {/* 초대 링크 */}
            {usersSubTab === "invites" && <AdminInvitesPanel />}

            {/* ── 사용자 추가 모달 ───────────────────────────── */}
            <Modal open={createOpen} onClose={closeCreate} title={t("admin.users.add")} size="sm">
              <form onSubmit={handleCreateSubmit} noValidate style={{ display: "grid", gap: "12px" }}>
                <FormField label={t("admin.users.colEmail")}>
                  <Input
                    type="email"
                    value={createEmail}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => { setCreateEmail(e.target.value); setCreateError(null); }}
                    placeholder="user@example.com"
                    autoFocus
                  />
                </FormField>
                <Checkbox
                  label={t("admin.create.makeAdmin")}
                  checked={createIsAdmin}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setCreateIsAdmin(e.target.checked)}
                />
                <p className="admin-help-text" style={{ margin: 0 }}>
                  {t("admin.create.help")}
                </p>
                {createError && <p className="admin-pin-error" role="alert">{createError}</p>}
                <div className="admin-modal-actions">
                  <Button size="sm" type="button" onClick={closeCreate}>{t("admin.cancel")}</Button>
                  <Button size="sm" variant="primary" type="submit"
                    disabled={createSubmitting || !createEmail.trim()} loading={createSubmitting}>
                    {t("admin.create.submit")}
                  </Button>
                </div>
              </form>
            </Modal>

            {/* ── 비밀번호 설정 토큰 표시 모달 ────────────────────────── */}
            <Modal open={passwordToken !== null} onClose={closePasswordToken} title={t("admin.passwordToken.title")} size="md">
              <div style={{ display: "grid", gap: "12px" }}>
                <p className="admin-help-text" style={{ margin: 0 }}>
                  {t("admin.passwordToken.desc", { email: tokenEmail })}
                </p>
                <div className="admin-invite-token-box">
                  <code className="admin-invite-token">{passwordToken}</code>
                  <Button size="sm" type="button" onClick={handleCopyToken}>
                    {tokenCopied ? <><Icon name="check" /> {t("admin.copied")}</> : t("admin.copy")}
                  </Button>
                </div>
                <p className="admin-tunnel-notice" style={{ margin: 0 }}>
                  {t("admin.passwordToken.validity")}<br />
                  {t("admin.passwordToken.lost")}
                </p>
                <div className="admin-modal-actions">
                  <Button size="sm" variant="primary" type="button" onClick={closePasswordToken}>{t("admin.close")}</Button>
                </div>
              </div>
            </Modal>

            {/* ── 토큰 재발급 확인 모달 (발급할 때 서버가 관리자 PIN을 물음) ── */}
            <Modal open={reissueTarget !== null} onClose={closeReissue} title={t("admin.reissue.title")} size="sm">
              <form onSubmit={handleReissueSubmit} noValidate style={{ display: "grid", gap: "12px" }}>
                <p style={{ margin: 0, fontSize: "13px", color: "var(--text-muted)" }}>
                  {t("admin.reissue.descBefore")}<strong style={{ color: "var(--text)" }}>{reissueTarget?.email}</strong>{t("admin.reissue.descAfter")}
                  <br />{t("admin.reissue.note")}
                </p>
                {reissueError && <p className="admin-pin-error" role="alert">{reissueError}</p>}
                <div className="admin-modal-actions">
                  <Button size="sm" type="button" onClick={closeReissue}>{t("admin.cancel")}</Button>
                  <Button size="sm" variant="primary" type="submit"
                    disabled={reissueSubmitting} loading={reissueSubmitting}>
                    {t("admin.reissue.submit")}
                  </Button>
                </div>
              </form>
            </Modal>

            {/* ── 패스키·싱글 사인온 연결 지우기 확인 모달 (서버가 관리자 PIN을 물음) ── */}
            <Modal
              open={passkeyTarget !== null}
              onClose={closePasskeyReset}
              title={t(resetKind === "oidc" ? "admin.resetSso.title" : "admin.resetPasskeys.title")}
              size="sm"
            >
              <form onSubmit={handlePasskeyResetSubmit} noValidate style={{ display: "grid", gap: "12px" }}>
                <p style={{ margin: 0, fontSize: "13px", color: "var(--text-muted)" }}>
                  <strong style={{ color: "var(--text)" }}>{passkeyTarget?.email}</strong><br />
                  {resetKind === "oidc"
                    ? t("admin.resetSso.desc")
                    : t("admin.resetPasskeys.desc", { n: passkeyTarget?.passkeyCount ?? 0 })}
                </p>
                {passkeyError && <p className="admin-pin-error" role="alert">{passkeyError}</p>}
                <div className="admin-modal-actions">
                  <Button size="sm" type="button" onClick={closePasskeyReset}>{t("admin.cancel")}</Button>
                  <Button size="sm" variant="danger" type="submit" disabled={passkeySubmitting} loading={passkeySubmitting}>
                    {t(resetKind === "oidc" ? "admin.resetSso.submit" : "admin.resetPasskeys.submit")}
                  </Button>
                </div>
              </form>
            </Modal>

            {/* ── 삭제 확인 모달 ─────────────────────────────── */}
            <Modal open={deleteTarget !== null} onClose={closeDelete} title={t("admin.deleteUser.title")} size="sm">
              <form onSubmit={handleDeleteSubmit} noValidate style={{ display: "grid", gap: "12px" }}>
                <p style={{ margin: 0, fontSize: "13px", color: "var(--text-muted)" }}>
                  {t("admin.deleteUser.descBefore")}<strong style={{ color: "var(--text)" }}>{deleteTarget?.email}</strong>{t("admin.deleteUser.descAfter")}<br />
                  {t("admin.deleteUser.note")}
                </p>
                {deleteError && <p className="admin-pin-error" role="alert">{deleteError}</p>}
                <div className="admin-modal-actions">
                  <Button size="sm" type="button" onClick={closeDelete}>{t("admin.cancel")}</Button>
                  <Button size="sm" variant="danger" type="submit"
                    disabled={deleteSubmitting} loading={deleteSubmitting}>
                    {t("admin.delete")}
                  </Button>
                </div>
              </form>
            </Modal>
          </>
        )}

        {/* 모듈 레지스트리 */}
        {activeSection === "modules" && (
          <>
            <div className="admin-content-header">
              <h1 className="admin-content-title">{t("admin.sections.modules")}</h1>
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <Button size="sm" type="button" onClick={() => void handleModuleReload()} disabled={reloading}>
                  {reloading ? t("admin.modules.reloading") : t("admin.modules.reload")}
                </Button>
                {reloadMessage && (
                  <span style={{ fontSize: "13px", color: "var(--text-muted)" }}>{reloadMessage}</span>
                )}
              </div>
            </div>

            {modulesLoading && (
              <p style={{ fontSize: "13px", color: "var(--text-muted)" }}>{t("admin.loadingList")}</p>
            )}
            {modulesError && (
              <p style={{ fontSize: "13px", color: "var(--err)" }}>{modulesError}</p>
            )}
            {!modulesLoading && !modulesError && modules.length === 0 && (
              <div className="admin-panel-placeholder">
                <Icon name="blocks" size="xl" className="admin-panel-placeholder-icon" />
                <p className="admin-panel-placeholder-title">{t("admin.modules.empty")}</p>
                <p className="admin-panel-placeholder-desc">
                  {t("admin.modules.emptyDesc")}
                </p>
              </div>
            )}
            {modules.length > 0 && (
              <ul className="admin-module-list">
                {modules.map((mod) => (
                  <li key={mod.name} className="admin-module-item">
                    <div className="admin-module-item-header">
                      <span className="admin-module-name">{mod.name}</span>
                      <span className="admin-module-version">v{mod.version}</span>
                    </div>
                    <span className="admin-module-path">{t("admin.modules.path")} {mod.basePath}</span>
                    {mod.dependencies.length > 0 && (
                      <span className="admin-module-path">{t("admin.modules.deps")} {mod.dependencies.join(", ")}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {/* 터널 */}
        {activeSection === "tunnel" && (
          <>
            <div className="admin-content-header">
              <h1 className="admin-content-title">Cloudflare Tunnel</h1>
              <span className={`admin-badge ${tunnelRunning ? "admin-badge-ok" : ""}`}>
                {tunnelRunning ? t("admin.tunnel.running") : t("admin.tunnel.stopped")}
              </span>
            </div>

            {/* 모드 선택 */}
            <div className="admin-tunnel-section">
              <p className="admin-panel-sub-title">{t("admin.tunnel.mode")}</p>
              <FormField label={t("admin.tunnel.modeSelect")}>
                <Select
                  value={tunnelMode}
                  options={[
                    { value: "quick", label: t("admin.tunnel.quick") },
                    { value: "named", label: t("admin.tunnel.named") },
                  ]}
                  onChange={(e) => setTunnelMode(e.target.value as TunnelMode)}
                  disabled={tunnelRunning}
                />
              </FormField>

              {tunnelMode === "named" && (
                <FormField
                  label={t("admin.tunnel.token")}
                  helpText={tunnelHasToken
                    ? t("admin.tunnel.tokenSaved")
                    : t("admin.tunnel.tokenHelp")}
                >
                  <Input
                    type="password"
                    value={tunnelToken}
                    onChange={(e) => setTunnelToken(e.target.value)}
                    placeholder={tunnelHasToken ? t("admin.tunnel.tokenUseSaved") : "eyJ..."}
                    disabled={tunnelRunning}
                  />
                </FormField>
              )}
            </div>

            {/* URL 표시 */}
            {tunnelRunning && tunnelUrl && (
              <div className="admin-tunnel-url-box">
                <span className="admin-tunnel-url-label">{t("admin.tunnel.url")}</span>
                {tunnelUrl === 'named' ? (
                  <div className="admin-tunnel-url-row">
                    <code className="admin-tunnel-url" style={{ color: 'var(--ok)' }}>
                      {t("admin.tunnel.namedUrl")}
                    </code>
                  </div>
                ) : (
                  <div className="admin-tunnel-url-row">
                    <code className="admin-tunnel-url">{tunnelUrl}</code>
                    <Button size="sm" type="button" onClick={handleTunnelCopy}>
                      {tunnelCopied ? <><Icon name="check" /> {t("admin.copied")}</> : t("admin.copy")}
                    </Button>
                  </div>
                )}
              </div>
            )}

            {tunnelError && (
              <p style={{ fontSize: "13px", color: "var(--err)", margin: "0" }}>{tunnelError}</p>
            )}

            {/* 시작/중지 버튼 */}
            <div style={{ display: "flex", gap: "8px", marginTop: "4px" }}>
              {!tunnelRunning ? (
                <Button
                  variant="primary"
                  type="button"
                  onClick={() => void handleTunnelStart()}
                  disabled={tunnelLoading || (tunnelMode === "named" && !tunnelToken && !tunnelHasToken)}
                  loading={tunnelLoading}
                >
                  {t("admin.tunnel.start")}
                </Button>
              ) : (
                <Button
                  type="button"
                  onClick={() => void handleTunnelStop()}
                  disabled={tunnelLoading}
                  loading={tunnelLoading}
                >
                  {t("admin.tunnel.stop")}
                </Button>
              )}
            </div>

            <p className="admin-tunnel-notice">
              {t("admin.tunnel.note1")}<br />
              {t("admin.tunnel.note2")}
            </p>
          </>
        )}

        {/* 시스템 설정 */}
        {activeSection === "system" && (
          <>
            <div className="admin-content-header">
              <h1 className="admin-content-title">{t("admin.sections.system")}</h1>
            </div>

            {/* 부분 초기화 */}
            <div className="admin-reset-zone admin-reset-zone-warn">
              <div className="admin-reset-zone-header">
                <div className="admin-reset-zone-info">
                  <p className="admin-reset-zone-title">{t("admin.reset.partial")}</p>
                  <p className="admin-reset-zone-desc">
                    {t("admin.reset.partialDesc1")}<br />
                    {t("admin.reset.partialDesc2")}
                  </p>
                </div>
                {resetPhase === "idle" && (
                  <Button size="sm" type="button" onClick={() => setResetPhase("p-confirm")}>
                    {t("admin.reset.button")}
                  </Button>
                )}
              </div>

              {resetPhase === "p-confirm" && (
                <div className="admin-reset-confirm">
                  <p className="admin-reset-confirm-text">
                    {t("admin.reset.partialConfirm1")}<br />{t("admin.reset.partialConfirm2")}
                  </p>
                  {resetPinError && <p className="admin-pin-error" role="alert">{resetPinError}</p>}
                  <div className="admin-reset-actions">
                    <Button size="sm" type="button" onClick={resetResetFlow}>{t("admin.cancel")}</Button>
                    <Button size="sm" variant="primary" type="button" loading={isResetting} disabled={isResetting}
                      onClick={() => void handlePartialResetSubmit()}>
                      {t("admin.reset.run")}
                    </Button>
                  </div>
                </div>
              )}

              {resetPhase === "p-done" && (
                <div className="admin-reset-done admin-reset-done-ok">
                  <Icon name="circle-check" size="xl" className="admin-reset-done-icon" />
                  <p className="admin-reset-done-title">{t("admin.reset.partialDone")}</p>
                  <p className="admin-reset-done-desc">{t("admin.reset.partialDoneDesc")}</p>
                  <Button size="sm" type="button" onClick={resetResetFlow}>{t("admin.close")}</Button>
                </div>
              )}
            </div>

            {/* 완전 초기화 */}
            {(resetPhase === "idle" ||
              resetPhase === "f-confirm-1" ||
              resetPhase === "f-confirm-2" ||
              resetPhase === "f-done") && (
              <div className="admin-reset-zone admin-reset-zone-danger">
                <div className="admin-reset-zone-header">
                  <div className="admin-reset-zone-info">
                    <p className="admin-reset-zone-title">{t("admin.reset.full")}</p>
                    <p className="admin-reset-zone-desc">
                      {t("admin.reset.fullDesc1")}<br />
                      {t("admin.reset.fullDesc2")}
                    </p>
                  </div>
                  {resetPhase === "idle" && (
                    <Button size="sm" variant="danger" type="button" onClick={() => setResetPhase("f-confirm-1")}>
                      {t("admin.reset.button")}
                    </Button>
                  )}
                </div>

                {resetPhase === "f-confirm-1" && (
                  <div className="admin-reset-confirm">
                    <p className="admin-reset-confirm-text">
                      {t("admin.reset.fullConfirm1")}<br />
                      {t("admin.reset.fullConfirm2")}
                    </p>
                    <div className="admin-reset-actions">
                      <Button size="sm" type="button" onClick={resetResetFlow}>{t("admin.cancel")}</Button>
                      <Button size="sm" variant="danger" type="button" onClick={() => setResetPhase("f-confirm-2")}>
                        {t("admin.reset.continue")}
                      </Button>
                    </div>
                  </div>
                )}

                {resetPhase === "f-confirm-2" && (
                  <div className="admin-reset-confirm">
                    <p className="admin-reset-confirm-text">
                      <strong>{t("admin.reset.irreversible")}</strong><br />
                      {t("admin.reset.fullFinal1")}<br />
                      {t("admin.reset.fullFinal2")}
                    </p>
                    {resetPinError && <p className="admin-pin-error" role="alert">{resetPinError}</p>}
                    <div className="admin-reset-actions">
                      <Button size="sm" type="button" onClick={resetResetFlow}>{t("admin.cancel")}</Button>
                      <Button size="sm" variant="danger" type="button" loading={isResetting} disabled={isResetting}
                        onClick={() => void handleFactoryResetSubmit()}>
                        {t("admin.reset.fullRun")}
                      </Button>
                    </div>
                  </div>
                )}

                {resetPhase === "f-done" && (
                  <div className="admin-reset-done" style={{ borderColor: "var(--err-border)", background: "var(--err-subtle)" }}>
                    <Icon name="triangle-alert" size="xl" className="admin-reset-done-icon" />
                    <p className="admin-reset-done-title" style={{ color: "var(--err)" }}>{t("admin.reset.fullDone")}</p>
                    <p className="admin-reset-done-desc">{t("admin.reset.fullDoneDesc")}</p>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* 보안 설정 */}
        {activeSection === "security" && (
          <>
            <div className="admin-content-header">
              <h1 className="admin-content-title">{t("admin.sections.security")}</h1>
            </div>
            <AdminSecurityPanel />
            <p className="admin-panel-sub-title">{t("admin.pin.title")}</p>

            {pinSuccess ? (
              <div className="admin-pin-success">
                <Icon name="circle-check" size="xl" className="admin-pin-success-icon" />
                <p className="admin-pin-success-title">{t("admin.pin.changed")}</p>
                <p className="admin-pin-success-desc">
                  {t("admin.pin.changedDesc")}
                </p>
                <Button size="sm" type="button" onClick={resetPinForm}>{t("admin.pin.again")}</Button>
              </div>
            ) : (
              <form className="admin-pin-form" onSubmit={handlePinChange} noValidate>
                <FormField label={t("admin.pin.current")} htmlFor="pin-current">
                  <PinInput length={ADMIN_PIN_POLICY.legacyMaxLength} value={currentPin}
                    onChange={(val: string) => { setCurrentPin(val); setPinError(""); }} />
                </FormField>
                <FormField label={t("admin.pin.new")} htmlFor="pin-new">
                  <PinInput length={ADMIN_PIN_POLICY.maxLength} value={newPin}
                    onChange={(val: string) => { setNewPin(val); setPinError(""); }} />
                </FormField>
                {newPin.length >= ADMIN_PIN_POLICY.minLength && isEasyAdminPin(newPin)
                  ? <p className="admin-pin-error" role="alert">{t("adminPin.easy")}</p>
                  : <p className="admin-pin-hint">{t("adminPin.hint", { min: ADMIN_PIN_POLICY.minLength, max: ADMIN_PIN_POLICY.maxLength })} {t("admin.pin.lockNote")}</p>}
                <FormField label={t("admin.pin.confirm")} htmlFor="pin-confirm">
                  <PinInput length={ADMIN_PIN_POLICY.maxLength} value={confirmPin}
                    onChange={(val: string) => { setConfirmPin(val); setPinError(""); }} />
                </FormField>
                {pinError && <p className="admin-pin-error" role="alert">{pinError}</p>}
                <Button variant="primary" type="submit"
                  disabled={currentPin.length < ADMIN_PIN_POLICY.minLength || newPin.length < ADMIN_PIN_POLICY.minLength || confirmPin.length < ADMIN_PIN_POLICY.minLength || isPinChanging}
                  loading={isPinChanging}>
                  {t("admin.pin.submit")}
                </Button>
              </form>
            )}
          </>
        )}

        {/* 감사 로그 */}
        {activeSection === "audit" && <AdminAuditPanel />}

      </div>
    </div>
  );
}
