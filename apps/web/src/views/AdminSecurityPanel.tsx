import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, Modal, RadioGroup, Switch } from "@fieldstack/controls";

import { apiFetch } from "../lib/apiFetch";
import { mergeDraft, type AuthPolicy, type Registration } from "../lib/securityDraft";
import { TotpSetupModal } from "./TotpSetupView";

// 관리 화면 "보안 설정" 위쪽 — 로그인 방법·회원가입·2단계 인증 요구 (5부 F5).
// 저장할 때 서버가 관리자 PIN을 묻고(5분 안에 맞혔으면 안 물음), 바뀐 내용은 감사 로그에 남는다.
// 마지막 로그인 방법을 끄는 것은 화면도 막고 서버도 거절한다(LAST_LOGIN_METHOD).
// 패스키·외부 로그인(OIDC)이 생기면 서버의 methods 목록에 함께 나온다 — 화면은 그 목록으로 센다.



interface LoginMethod {
  id: string;
  label: string;
  enabled: boolean;
  /** 켜져 있어도 실제로 쓸 수 있는지 (예: 패스키는 등록한 관리자가 있어야) */
  usable: boolean;
}

interface SecurityOverview {
  policy: AuthPolicy;
  methods: LoginMethod[];
  emailVerificationAvailable: boolean;
  selfTotpEnabled: boolean;
  activeWhitelistRules: number;
}

const REGISTRATION_VALUES: Registration[] = ["off", "whitelist", "open"];

function samePolicy(a: AuthPolicy, b: AuthPolicy): boolean {
  return a.passwordLogin === b.passwordLogin && a.registration === b.registration && a.requireMfa === b.requireMfa;
}

export function AdminSecurityPanel() {
  const { t } = useTranslation();
  const [overview, setOverview] = useState<SecurityOverview | null>(null);
  const [draft, setDraft] = useState<AuthPolicy | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastMethodAlert, setLastMethodAlert] = useState(false);
  const [totpOpen, setTotpOpen] = useState(false);
  // 다시 읽을 때 "이전 저장값"과 비교하려고 (초안 맞추기)
  const overviewRef = useRef<SecurityOverview | null>(null);
  overviewRef.current = overview;

  /**
   * keepDraft: 저장하지 않은 바뀐 값을 그대로 둔다 (예: "내 2단계 인증 등록"을 마친 뒤 — 등록 여부만 새로 읽음).
   * 저장한 값과 같은 칸은 새로 읽은 값을 따르고, 고친 칸만 남는다.
   */
  const load = useCallback(async (keepDraft = false) => {
    setLoadError(null);
    try {
      const res = await apiFetch("/admin/security");
      const json = (await res.json()) as { success: boolean; error?: string; data?: SecurityOverview };
      if (!res.ok || !json.success || !json.data) {
        setLoadError(json.error ?? t("adminSecurity.loadFailed"));
        return;
      }
      const fresh = json.data;
      const before = overviewRef.current;
      setOverview(fresh);
      setDraft((prevDraft) =>
        keepDraft && prevDraft && before ? mergeDraft(before.policy, prevDraft, fresh.policy) : fresh.policy,
      );
    } catch {
      setLoadError(t("adminSecurity.serverError"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loadError) return <Alert variant="error">{loadError}</Alert>;
  if (!overview || !draft) return <p className="admin-help-text">{t("adminSecurity.loading")}</p>;

  // 비밀번호 말고 켜져 있고 쓸 수 있는 로그인 방법이 있는지 (지금은 비밀번호뿐 — 패스키·OIDC 자리)
  const otherUsableMethod = overview.methods.some((m) => m.id !== "password" && m.enabled && m.usable);
  const otherMethods = overview.methods.filter((m) => m.id !== "password");
  const dirty = !samePolicy(draft, overview.policy);
  const mfaBlocked = !overview.selfTotpEnabled && !overview.policy.requireMfa;

  const update = (patch: Partial<AuthPolicy>) => {
    setDraft({ ...draft, ...patch });
    setSaved(false);
    setSaveError(null);
  };

  const onPasswordLogin = (next: boolean) => {
    if (!next && !otherUsableMethod) {
      setLastMethodAlert(true);
      return;
    }
    update({ passwordLogin: next });
  };

  const save = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const res = await apiFetch("/admin/security", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      const json = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        code?: string;
        error?: string;
        data?: SecurityOverview;
      };
      if (json.code === "LAST_LOGIN_METHOD") {
        setLastMethodAlert(true);
        return;
      }
      if (!res.ok || !json.success || !json.data) {
        setSaveError(
          json.code === "PIN_REQUIRED"
            ? t("adminSecurity.pinRequired")
            : json.error ?? t("adminSecurity.saveFailed"),
        );
        return;
      }
      setOverview(json.data);
      setDraft(json.data.policy);
      setSaved(true);
    } catch {
      setSaveError(t("adminSecurity.serverError"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="admin-security">
      {/* 로그인 방법 */}
      <p className="admin-panel-sub-title">{t("adminSecurity.methodsTitle")}</p>
      <div className="admin-reset-zone admin-security-card">
        <div className="admin-security-row">
          <div className="admin-reset-zone-info">
            <p className="admin-reset-zone-title">{t("adminSecurity.passwordLogin")}</p>
            <p className="admin-reset-zone-desc">{t("adminSecurity.passwordLoginDesc")}</p>
          </div>
          <Switch
            id="sec-password-login"
            checked={draft.passwordLogin}
            onChange={onPasswordLogin}
            label={draft.passwordLogin ? t("adminSecurity.on") : t("adminSecurity.off")}
          />
        </div>
        {otherMethods.length === 0 && (
          <p className="admin-help-text">{t("adminSecurity.noOtherMethods")}</p>
        )}
      </div>

      {/* 회원가입 */}
      <p className="admin-panel-sub-title">{t("adminSecurity.registrationTitle")}</p>
      <div className="admin-reset-zone admin-security-card">
        <RadioGroup
          name="sec-registration"
          options={REGISTRATION_VALUES.map((value) => ({ value, label: t(`adminSecurity.registration.${value}`) }))}
          value={draft.registration}
          onChange={(value) => update({ registration: value as Registration })}
        />
        <p className="admin-help-text">
          {t("adminSecurity.inviteStillWorks")}
          {!overview.emailVerificationAvailable && ` ${t("adminSecurity.noSmtp")}`}
        </p>
        {draft.registration === "whitelist" && overview.activeWhitelistRules === 0 && (
          <Alert variant="warning">{t("adminSecurity.whitelistEmpty")}</Alert>
        )}
        {draft.registration === "open" && overview.activeWhitelistRules > 0 && (
          <Alert variant="warning">{t("adminSecurity.whitelistActive", { count: overview.activeWhitelistRules })}</Alert>
        )}
      </div>

      {/* 2단계 인증 요구 */}
      <p className="admin-panel-sub-title">{t("adminSecurity.mfaTitle")}</p>
      <div className="admin-reset-zone admin-security-card">
        <div className="admin-security-row">
          <div className="admin-reset-zone-info">
            <p className="admin-reset-zone-title">{t("adminSecurity.requireMfa")}</p>
            <p className="admin-reset-zone-desc">{t("adminSecurity.requireMfaDesc")}</p>
          </div>
          <Switch
            id="sec-require-mfa"
            checked={draft.requireMfa}
            onChange={(next) => update({ requireMfa: next })}
            disabled={mfaBlocked}
            label={draft.requireMfa ? t("adminSecurity.on") : t("adminSecurity.off")}
          />
        </div>
        {overview.selfTotpEnabled ? (
          <p className="admin-help-text">{t("adminSecurity.selfTotpDone")}</p>
        ) : (
          <div className="admin-security-row">
            <p className="admin-help-text">{t("adminSecurity.selfTotpNeeded")}</p>
            <Button size="sm" type="button" onClick={() => setTotpOpen(true)}>
              {t("adminSecurity.selfTotpSetup")}
            </Button>
          </div>
        )}
      </div>

      <div className="admin-security-actions">
        {saveError && <p className="admin-pin-error" role="alert">{saveError}</p>}
        {saved && !dirty && <p className="admin-security-saved" role="status">{t("adminSecurity.saved")}</p>}
        <Button size="sm" type="button" disabled={!dirty || saving} onClick={() => setDraft(overview.policy)}>
          {t("adminSecurity.revert")}
        </Button>
        <Button size="sm" variant="primary" type="button" disabled={!dirty || saving} loading={saving} onClick={() => void save()}>
          {t("adminSecurity.save")}
        </Button>
      </div>
      <p className="admin-help-text">{t("adminSecurity.pinNote")}</p>

      <Modal
        open={lastMethodAlert}
        onClose={() => setLastMethodAlert(false)}
        title={t("adminSecurity.methodsTitle")}
        size="sm"
        footer={
          <Button variant="primary" type="button" onClick={() => setLastMethodAlert(false)}>
            {t("adminSecurity.ok")}
          </Button>
        }
      >
        <p className="admin-reset-zone-desc" role="alert">{t("adminSecurity.lastLoginMethod")}</p>
      </Modal>

      {totpOpen && (
        <TotpSetupModal
          onClose={() => setTotpOpen(false)}
          onDone={() => {
            setTotpOpen(false);
            // 등록 여부만 새로 읽고, 저장하지 않은 바뀐 값은 그대로 둔다
            void load(true);
          }}
        />
      )}
    </div>
  );
}
