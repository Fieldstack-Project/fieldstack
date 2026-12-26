import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, FormField, Input, Modal, Switch, Textarea } from "@fieldstack/controls";
import { checkOidcForm, checkPasskeySite, resolvePasskeySite, type PasskeySiteIssue } from "@fieldstack/core/browser";

import { apiFetch } from "../lib/apiFetch";
import { PASSKEYS_CHANGED_EVENT, passkeyBlock, passkeyBlockText, passkeySiteText } from "../lib/passkeys";
import {
  mergeDraft,
  passkeysLost,
  sameOidcProvider,
  samePasskeySite,
  samePolicy,
  type AuthPolicy,
} from "../lib/securityDraft";
import { AdminOidcCard, type OidcStatus } from "./AdminOidcCard";
import { TotpSetupModal } from "./TotpSetupView";

// 관리 화면 "보안 설정" 위쪽 — 로그인 방법·회원가입·2단계 인증 요구 (5부 F5).
// 저장할 때 서버가 관리자 PIN을 묻고(5분 안에 맞혔으면 안 물음), 바뀐 내용은 감사 로그에 남는다.
// 마지막 로그인 방법을 끄는 것은 화면도 막고 서버도 거절한다(LAST_LOGIN_METHOD).
// 패스키는 등록한, 싱글 사인온은 연결한 활성 관리자가 있을 때만 "쓸 수 있는 방법"이다 — 서버의 methods 목록(usable)으로 센다.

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
  /** 내 계정에 쓸 수 있는 패스키가 있는지 */
  selfPasskey: boolean;
  /** 패스키가 없는 활성 사용자 수 */
  usersWithoutPasskey: number;
  /** 싱글 사인온을 연결하지 않은 활성 사용자 수 */
  usersWithoutOidc: number;
  /** 둘 다 없는 활성 사용자 수 */
  usersWithoutEither: number;
  oidc: OidcStatus;
  /** 서버 설정(ALLOWED_ORIGINS·APP_URL)에서 패스키에 쓸 수 있는 주소 (아래 칸을 비웠을 때 쓰는 값) */
  passkeyDefaultOrigins: string[];
  /** 등록된 패스키 수 (RP ID마다) */
  passkeyCounts: { rpId: string; count: number }[];
}

const siteOf = (policy: AuthPolicy) => ({ rpId: policy.passkeyRpId, origins: policy.passkeyOrigins });

export function AdminSecurityPanel() {
  const { t } = useTranslation();
  const [overview, setOverview] = useState<SecurityOverview | null>(null);
  const [draft, setDraft] = useState<AuthPolicy | null>(null);
  // 새로 적은 싱글 사인온 클라이언트 시크릿 (저장된 값은 서버가 돌려주지 않음)
  const [oidcSecret, setOidcSecret] = useState("");
  const [showOidcIssues, setShowOidcIssues] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastMethodAlert, setLastMethodAlert] = useState(false);
  const [totpOpen, setTotpOpen] = useState(false);
  // 주소 칸의 잘못된 값은 칸을 떠나거나 저장할 때 알린다 (적는 도중에는 조용히)
  const [showSiteIssues, setShowSiteIssues] = useState(false);
  const [confirmSite, setConfirmSite] = useState(false);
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

  // 개인 설정 창에서 패스키를 등록·삭제하면 "쓸 수 있는 방법"이 바뀐다 (고친 칸은 그대로 둠)
  useEffect(() => {
    const refresh = () => void load(true);
    window.addEventListener(PASSKEYS_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(PASSKEYS_CHANGED_EVENT, refresh);
  }, [load]);

  if (loadError) return <Alert variant="error">{loadError}</Alert>;
  if (!overview || !draft) return <p className="admin-help-text">{t("adminSecurity.loading")}</p>;

  const adminHasPasskey = overview.methods.some((m) => m.id === "passkey" && m.usable);
  const savedSite = resolvePasskeySite(siteOf(overview.policy), overview.passkeyDefaultOrigins);
  const passkeyProblem = passkeyBlock(savedSite);
  const siteText = passkeySiteText(savedSite);
  const siteChanged = !samePasskeySite(draft, overview.policy);
  const siteCheck = checkPasskeySite(siteOf(draft));
  const nextSite = siteCheck.ok ? resolvePasskeySite(siteCheck.site, overview.passkeyDefaultOrigins) : null;
  const lostPasskeys = siteChanged && nextSite ? passkeysLost(overview.passkeyCounts, savedSite, nextSite) : 0;
  const rpIdChanged = nextSite !== null && nextSite.rpId !== savedSite.rpId;
  const blocksThisAddress = siteChanged && nextSite !== null && !passkeyProblem && passkeyBlock(nextSite) === "other_address";
  const siteErrors = (field: PasskeySiteIssue["field"]) =>
    showSiteIssues && !siteCheck.ok
      ? siteCheck.issues
          .filter((i) => i.field === field)
          .map((i) => t(`adminSecurity.passkeySite.${i.field}Issue.${i.issue}`, { value: i.value, rpId: draft.passkeyRpId.trim() }))
      : [];
  const originErrors = siteErrors("origins");
  const dirty = !samePolicy(draft, overview.policy) || oidcSecret.trim() !== "";
  const oidcMethodUsable = overview.methods.some((m) => m.id === "oidc" && m.usable);
  const oidcSelfFactor = draft.oidcLogin && draft.oidcTrustMfa && overview.oidc.selfLinked;
  const selfHasFactor = overview.selfTotpEnabled || (overview.selfPasskey && draft.passkeyLogin) || oidcSelfFactor;
  // 비밀번호 로그인을 끄면 들어올 수 없는 사람 수 — 남는 방법에 따라 다르다
  const lockedOutUsers =
    draft.passkeyLogin && draft.oidcLogin
      ? overview.usersWithoutEither
      : draft.oidcLogin
      ? overview.usersWithoutOidc
      : overview.usersWithoutPasskey;
  const oidcCheck = checkOidcForm(
    {
      displayName: draft.oidcDisplayName,
      issuer: draft.oidcIssuer,
      discoveryUrl: draft.oidcDiscoveryUrl,
      clientId: draft.oidcClientId,
    },
    {
      enabled: draft.oidcLogin,
      hasSecret: oidcSecret.trim() !== "" || overview.oidc.secret === "ok",
      allowPrivateHttp: draft.oidcAllowPrivateHttp,
    },
  );
  const mfaBlocked = !selfHasFactor && !overview.policy.requireMfa;

  const update = (patch: Partial<AuthPolicy>) => {
    setDraft({ ...draft, ...patch });
    setSaved(false);
    setSaveError(null);
  };

  const onLoginMethod = (patch: Partial<AuthPolicy>) => {
    const next = { ...draft, ...patch };
    // 공급자 설정을 함께 바꾸는 중이면 저장할 때 서버가 본다 (이유를 따로 알려 줌)
    if (!next.passwordLogin && !(next.passkeyLogin && adminHasPasskey) && !(next.oidcLogin && oidcMethodUsable)) {
      setLastMethodAlert(true);
      return;
    }
    update(patch);
  };

  const updateSite = (patch: Partial<Pick<AuthPolicy, "passkeyRpId" | "passkeyOrigins">>) => {
    setShowSiteIssues(false);
    update(patch);
  };

  /** 이미 등록한 패스키를 못 쓰게 되는 변경이면 먼저 묻는다 */
  const requestSave = () => {
    setShowSiteIssues(true);
    if (!siteCheck.ok) {
      // 저장 단추에서는 위쪽 칸의 이유가 안 보일 수 있어 틀린 칸으로 옮긴다
      const field = siteCheck.issues[0]?.field === "rpId" ? "sec-passkey-rp-id" : "sec-passkey-origins";
      document.getElementById(field)?.focus();
      return;
    }
    // 싱글 사인온 칸은 건드렸거나 켤 때만 본다 (다른 설정을 저장하는데 막히지 않게 — 서버와 같음)
    const oidcTouched =
      !sameOidcProvider(draft, overview.policy) ||
      draft.oidcDisplayName !== overview.policy.oidcDisplayName ||
      (draft.oidcLogin && !overview.policy.oidcLogin) ||
      oidcSecret.trim() !== "";
    setShowOidcIssues(true);
    if (oidcTouched && !oidcCheck.ok) {
      document.getElementById(`sec-oidc-${oidcCheck.issues[0]?.field ?? "issuer"}`)?.focus();
      return;
    }
    if (lostPasskeys > 0) setConfirmSite(true);
    else void save();
  };

  const save = async () => {
    setConfirmSite(false);
    if (saving || !dirty) return;
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const res = await apiFetch("/admin/security", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...draft, ...(oidcSecret.trim() ? { oidcClientSecret: oidcSecret.trim() } : {}) }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        code?: string;
        error?: string;
        reason?: string;
        found?: string;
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
            : json.code === "PASSKEY_SITE_LOCKOUT"
            ? t("adminSecurity.passkeySite.lockout")
            : json.code === "MFA_SELF_REQUIRED"
            ? t("adminSecurity.mfaSelfRequired")
            : json.code === "OIDC_DISCOVERY_FAILED"
            ? t(`adminSecurity.oidc.discovery.${json.reason ?? "unreachable"}`, { found: json.found ?? "" })
            : json.code === "OIDC_PROVIDER_LOCKOUT"
            ? t("adminSecurity.oidc.providerLockout")
            : json.code === "OIDC_PRIVATE_HTTP_LOCKOUT"
            ? t("adminSecurity.oidc.privateHttpLockout")
            : json.code === "OIDC_SITE_LOCKOUT"
            ? t("adminSecurity.oidc.siteLockout")
            : json.code === "INVALID_OIDC"
            ? t("adminSecurity.oidc.invalid")
            : json.error ?? t("adminSecurity.saveFailed"),
        );
        return;
      }
      setOverview(json.data);
      setDraft(json.data.policy);
      setOidcSecret("");
      setShowOidcIssues(false);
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
            onChange={(next) => onLoginMethod({ passwordLogin: next })}
            label={draft.passwordLogin ? t("adminSecurity.on") : t("adminSecurity.off")}
          />
        </div>
        {!draft.passwordLogin && lockedOutUsers > 0 && (
          <Alert variant="warning">
            {t(draft.oidcLogin ? "adminSecurity.oidc.usersWithout" : "adminSecurity.usersWithoutPasskey", { count: lockedOutUsers })}
          </Alert>
        )}
        <div className="admin-security-row">
          <div className="admin-reset-zone-info">
            <p className="admin-reset-zone-title">{t("adminSecurity.passkeyLogin")}</p>
            <p className="admin-reset-zone-desc">{t("adminSecurity.passkeyLoginDesc")}</p>
          </div>
          <Switch
            id="sec-passkey-login"
            checked={draft.passkeyLogin}
            onChange={(next) => onLoginMethod({ passkeyLogin: next })}
            label={draft.passkeyLogin ? t("adminSecurity.on") : t("adminSecurity.off")}
          />
        </div>
        {passkeyProblem && (
          <Alert variant="warning">{passkeyBlockText(t, passkeyProblem, savedSite)}</Alert>
        )}
        <p className="admin-help-text">
          {siteText
            ? t("adminSecurity.passkeyAddressPinned", { address: siteText })
            : t("adminSecurity.passkeyAddressOpen", { host: window.location.hostname })}
        </p>
        {draft.passwordLogin && !adminHasPasskey && !oidcMethodUsable && (
          <p className="admin-help-text">{t("adminSecurity.passkeyNeedsAdmin")}</p>
        )}
        <FormField label={t("adminSecurity.passkeySite.rpId")} htmlFor="sec-passkey-rp-id">
          <Input
            id="sec-passkey-rp-id"
            value={draft.passkeyRpId}
            onChange={(e) => updateSite({ passkeyRpId: e.target.value })}
            onBlur={() => setShowSiteIssues(true)}
            placeholder="fieldstack.example.com"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={300}
            error={siteErrors("rpId")[0]}
            helpText={t("adminSecurity.passkeySite.rpIdHelp")}
          />
        </FormField>
        <FormField label={t("adminSecurity.passkeySite.origins")} htmlFor="sec-passkey-origins">
          <Textarea
            id="sec-passkey-origins"
            rows={3}
            value={draft.passkeyOrigins.join("\n")}
            onChange={(e) => updateSite({ passkeyOrigins: e.target.value ? e.target.value.split("\n") : [] })}
            onBlur={() => setShowSiteIssues(true)}
            placeholder="https://fieldstack.example.com"
            autoCapitalize="none"
            spellCheck={false}
            error={originErrors.length > 0 ? originErrors.join("\n") : undefined}
            helpText={t("adminSecurity.passkeySite.originsHelp")}
          />
        </FormField>
        {rpIdChanged && (
          <Alert variant="warning">
            {t("adminSecurity.passkeySite.rpIdWarning")}
            {lostPasskeys > 0 && ` ${t("adminSecurity.passkeySite.lost", { count: lostPasskeys })}`}
          </Alert>
        )}
        {!rpIdChanged && lostPasskeys > 0 && (
          <Alert variant="warning">{t("adminSecurity.passkeySite.lost", { count: lostPasskeys })}</Alert>
        )}
        {blocksThisAddress && (
          <Alert variant="warning">{t("adminSecurity.passkeySite.thisAddress", { address: window.location.origin })}</Alert>
        )}
      </div>

      {/* 싱글 사인온 */}
      <AdminOidcCard
        draft={draft}
        saved={overview.policy}
        status={overview.oidc}
        secret={oidcSecret}
        usable={oidcMethodUsable || adminHasPasskey}
        issues={showOidcIssues && !oidcCheck.ok ? oidcCheck.issues : []}
        onToggle={(next) => {
          setShowOidcIssues(false);
          onLoginMethod({ oidcLogin: next });
        }}
        onChange={update}
        onSecret={(value) => {
          setOidcSecret(value);
          update({});
        }}
        onClear={() => {
          setOidcSecret("");
          onLoginMethod({
            oidcLogin: false,
            oidcTrustMfa: false,
            oidcAllowPrivateHttp: false,
            oidcDisplayName: "",
            oidcIssuer: "",
            oidcDiscoveryUrl: "",
            oidcClientId: "",
          });
        }}
      />

      {/* 회원가입 */}
      <p className="admin-panel-sub-title">{t("adminSecurity.registrationTitle")}</p>
      <div className="admin-reset-zone admin-security-card">
        <div className="admin-security-row">
          <div className="admin-reset-zone-info">
            <p className="admin-reset-zone-title">{t("adminSecurity.registration")}</p>
            <p className="admin-reset-zone-desc">{t("adminSecurity.registrationDesc")}</p>
          </div>
          <Switch
            id="sec-registration"
            checked={draft.registration}
            onChange={(next) => update({ registration: next })}
            label={draft.registration ? t("adminSecurity.on") : t("adminSecurity.off")}
          />
        </div>
        {draft.registration && !draft.passwordLogin && !draft.oidcLogin && (
          <Alert variant="warning">{t("adminSecurity.registrationNeedsPassword")}</Alert>
        )}
        {!overview.emailVerificationAvailable && <p className="admin-help-text">{t("adminSecurity.noSmtp")}</p>}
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
        {(draft.oidcLogin || draft.oidcTrustMfa) && (
          <div className="admin-security-row">
            <div className="admin-reset-zone-info">
              <p className="admin-reset-zone-title">{t("adminSecurity.oidc.trustMfa")}</p>
              <p className="admin-reset-zone-desc">{t("adminSecurity.oidc.trustMfaDesc")}</p>
            </div>
            <Switch
              id="sec-oidc-trust-mfa"
              checked={draft.oidcTrustMfa}
              onChange={(next) => update({ oidcTrustMfa: next })}
              label={draft.oidcTrustMfa ? t("adminSecurity.on") : t("adminSecurity.off")}
            />
          </div>
        )}
        {selfHasFactor ? (
          <p className="admin-help-text">
            {overview.selfTotpEnabled
              ? t("adminSecurity.selfTotpDone")
              : overview.selfPasskey && draft.passkeyLogin
              ? t("adminSecurity.selfPasskeyDone")
              : t("adminSecurity.oidc.selfDone")}
          </p>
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
        <Button size="sm" type="button" disabled={!dirty || saving} onClick={() => { setDraft(overview.policy); setOidcSecret(""); setShowSiteIssues(false); setShowOidcIssues(false); }}>
          {t("adminSecurity.revert")}
        </Button>
        <Button size="sm" variant="primary" type="button" disabled={!dirty || saving} loading={saving} onClick={requestSave}>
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

      <Modal
        open={confirmSite}
        onClose={() => setConfirmSite(false)}
        title={t("adminSecurity.passkeySite.confirmTitle")}
        size="sm"
        footer={
          <>
            <Button type="button" onClick={() => setConfirmSite(false)}>
              {t("adminSecurity.passkeySite.cancel")}
            </Button>
            <Button variant="danger" type="button" onClick={() => void save()}>
              {t("adminSecurity.passkeySite.confirm")}
            </Button>
          </>
        }
      >
        <p className="admin-reset-zone-desc" role="alert">
          {t("adminSecurity.passkeySite.lost", { count: lostPasskeys })} {t("adminSecurity.passkeySite.confirmDesc")}
        </p>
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
