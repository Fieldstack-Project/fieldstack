import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, Card, FormField, Input, Modal, Textarea } from "@fieldstack/controls";
import { checkOidcForm, checkPasskeySite, resolvePasskeySite, type PasskeySiteIssue } from "@fieldstack/core/browser";

import { SwitchRow } from "../components/SwitchRow";
import { apiFetch } from "../lib/apiFetch";
import { passkeyBlock, passkeyBlockText, passkeySiteText } from "../lib/passkeys";
import {
  mergeDraft,
  passkeysLost,
  sameOidcProvider,
  samePasskeySite,
  samePolicy,
  type AuthPolicy,
} from "../lib/securityDraft";
import { AdminOidcCard, type OidcStatus } from "./AdminOidcCard";
import { AdminPinCard } from "./AdminPinCard";
import { TotpSetupModal } from "./TotpSetupView";

// 관리자 → 로그인과 보안. 카드마다 한 가지: 로그인 방법 · 가입과 2단계 인증 · 패스키 주소 · 싱글 사인온 · 관리자 PIN · 위험 구역.
// PIN 카드만 따로 저장하고 나머지는 아래 저장 단추 하나로 함께 저장한다.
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
  const [confirmHttp, setConfirmHttp] = useState(false);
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

  if (loadError) {
    return (
      <div className="admin-security">
        <Alert variant="error">{loadError}</Alert>
        <AdminPinCard />
      </div>
    );
  }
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

  const clearOidc = () => {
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

  const oidcOpen = draft.oidcLogin || overview.policy.oidcIssuer !== "" || overview.oidc.secret !== "none" || draft.oidcIssuer !== "";
  const oidcConfigured = overview.policy.oidcIssuer !== "" || overview.oidc.secret !== "none";

  return (
    <div className="admin-security">
      <div className="admin-columns">
        <div className="admin-column">
          <Card icon="log-in" title={t("adminSecurity.methodsTitle")} description={t("adminSecurity.methodsDesc")}>
            <div className="admin-card-rows">
              <SwitchRow
                id="sec-password-login"
                label={t("adminSecurity.passwordLogin")}
                hint={t("adminSecurity.passwordLoginDesc")}
                info={t("adminSecurity.passwordLoginInfo")}
                checked={draft.passwordLogin}
                onChange={(next) => onLoginMethod({ passwordLogin: next })}
              />
              {!draft.passwordLogin && lockedOutUsers > 0 && (
                <Alert variant="warning">
                  {t(draft.oidcLogin ? "adminSecurity.oidc.usersWithout" : "adminSecurity.usersWithoutPasskey", { count: lockedOutUsers })}
                </Alert>
              )}
              <SwitchRow
                id="sec-passkey-login"
                label={t("adminSecurity.passkeyLogin")}
                hint={t("adminSecurity.passkeyLoginDesc")}
                info={t("adminSecurity.passkeyLoginInfo")}
                checked={draft.passkeyLogin}
                onChange={(next) => onLoginMethod({ passkeyLogin: next })}
              />
              <SwitchRow
                id="sec-oidc-login"
                label={t("adminSecurity.oidc.login")}
                hint={t("adminSecurity.oidc.loginDesc")}
                info={t("adminSecurity.oidc.loginInfo")}
                checked={draft.oidcLogin}
                onChange={(next) => {
                  setShowOidcIssues(false);
                  onLoginMethod({ oidcLogin: next });
                }}
              />
            </div>
          </Card>

          <Card icon="shield-check" title={t("adminSecurity.accessTitle")} description={t("adminSecurity.accessDesc")}>
            <div className="admin-card-rows">
              <SwitchRow
                id="sec-registration"
                label={t("adminSecurity.registration")}
                hint={t("adminSecurity.registrationDesc")}
                info={[t("adminSecurity.registrationInfo"), ...(overview.emailVerificationAvailable ? [] : [t("adminSecurity.noSmtp")])].join(" ")}
                checked={draft.registration}
                onChange={(next) => update({ registration: next })}
              />
              {draft.registration && !draft.passwordLogin && !draft.oidcLogin && (
                <Alert variant="warning">{t("adminSecurity.registrationNeedsPassword")}</Alert>
              )}
              <SwitchRow
                id="sec-require-mfa"
                label={t("adminSecurity.requireMfa")}
                hint={t("adminSecurity.requireMfaDesc")}
                info={t("adminSecurity.requireMfaInfo")}
                checked={draft.requireMfa}
                disabled={mfaBlocked}
                onChange={(next) => update({ requireMfa: next })}
              />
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
              {(draft.oidcLogin || draft.oidcTrustMfa) && (
                <SwitchRow
                  id="sec-oidc-trust-mfa"
                  label={t("adminSecurity.oidc.trustMfa")}
                  hint={t("adminSecurity.oidc.trustMfaDesc")}
                  info={t("adminSecurity.oidc.trustMfaInfo")}
                  checked={draft.oidcTrustMfa}
                  onChange={(next) => update({ oidcTrustMfa: next })}
                />
              )}
            </div>
          </Card>

          <Card icon="fingerprint" title={t("adminSecurity.passkeyTitle")} description={t("adminSecurity.passkeyDesc")}>
            <div className="admin-card-fields">
              {passkeyProblem ? (
                <Alert variant="warning">{passkeyBlockText(t, passkeyProblem, savedSite)}</Alert>
              ) : (
                <p className="admin-help-text">
                  {siteText
                    ? t("adminSecurity.passkeyAddressPinned", { address: siteText })
                    : t("adminSecurity.passkeyAddressOpen", { host: window.location.hostname })}
                </p>
              )}
              <FormField label={t("adminSecurity.passkeySite.rpId")} htmlFor="sec-passkey-rp-id" info={t("adminSecurity.passkeySite.rpIdInfo")}>
                <Input
                  id="sec-passkey-rp-id"
                  value={draft.passkeyRpId}
                  onChange={(e) => updateSite({ passkeyRpId: e.target.value })}
                  onBlur={() => setShowSiteIssues(true)}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={300}
                  error={siteErrors("rpId")[0]}
                  helpText={t("adminSecurity.passkeySite.rpIdHelp")}
                />
              </FormField>
              <FormField label={t("adminSecurity.passkeySite.origins")} htmlFor="sec-passkey-origins" info={t("adminSecurity.passkeySite.originsInfo")}>
                <Textarea
                  id="sec-passkey-origins"
                  rows={3}
                  value={draft.passkeyOrigins.join("\n")}
                  onChange={(e) => updateSite({ passkeyOrigins: e.target.value ? e.target.value.split("\n") : [] })}
                  onBlur={() => setShowSiteIssues(true)}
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
          </Card>
        </div>

        <div className="admin-column">
          <AdminOidcCard
            open={oidcOpen}
            draft={draft}
            saved={overview.policy}
            status={overview.oidc}
            secret={oidcSecret}
            issues={showOidcIssues && !oidcCheck.ok ? oidcCheck.issues : []}
            onChange={update}
            onSecret={(value) => {
              setOidcSecret(value);
              update({});
            }}
          />
          <AdminPinCard />
          <Card icon="triangle-alert" className="admin-danger-card" title={t("adminSecurity.danger.title")} description={t("adminSecurity.danger.desc")}>
            <div className="admin-card-rows">
              <SwitchRow
                id="sec-oidc-private-http"
                label={t("adminSecurity.oidc.privateHttp")}
                hint={t("adminSecurity.oidc.privateHttpDesc")}
                info={t("adminSecurity.oidc.privateHttpInfo")}
                checked={draft.oidcAllowPrivateHttp}
                onChange={(next) => (next ? setConfirmHttp(true) : update({ oidcAllowPrivateHttp: false }))}
              />
              {oidcConfigured && (
                <div className="switch-row">
                  <div className="switch-row-text">
                    <p className="switch-row-title">{t("adminSecurity.oidc.clear")}</p>
                    <p>{t("adminSecurity.oidc.clearDesc")}</p>
                  </div>
                  <Button size="sm" variant="danger" type="button" onClick={clearOidc}>{t("admin.delete")}</Button>
                </div>
              )}
            </div>
          </Card>
        </div>
      </div>

      <div className="admin-security-actions">
        <p className="admin-help-text">{t("adminSecurity.pinNote")}</p>
        {saveError && <p className="admin-pin-error" role="alert">{saveError}</p>}
        {saved && !dirty && <p className="admin-security-saved" role="status">{t("adminSecurity.saved")}</p>}
        <div className="admin-security-buttons">
          <Button size="sm" type="button" disabled={!dirty || saving} onClick={() => { setDraft(overview.policy); setOidcSecret(""); setShowSiteIssues(false); setShowOidcIssues(false); }}>
            {t("adminSecurity.revert")}
          </Button>
          <Button size="sm" variant="primary" type="button" disabled={!dirty || saving} loading={saving} onClick={requestSave}>
            {t("adminSecurity.save")}
          </Button>
        </div>
      </div>

      <Modal
        open={confirmHttp}
        onClose={() => setConfirmHttp(false)}
        title={t("adminSecurity.oidc.privateHttp")}
        size="sm"
        footer={
          <>
            <Button type="button" onClick={() => setConfirmHttp(false)}>
              {t("adminSecurity.oidc.privateHttpCancel")}
            </Button>
            <Button
              variant="danger"
              type="button"
              onClick={() => {
                setConfirmHttp(false);
                update({ oidcAllowPrivateHttp: true });
              }}
            >
              {t("adminSecurity.oidc.privateHttpConfirm")}
            </Button>
          </>
        }
      >
        <p className="admin-reset-zone-desc" role="alert">{t("adminSecurity.oidc.privateHttpWarning")}</p>
      </Modal>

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
        <div className="admin-card-fields">
          <p className="admin-reset-zone-desc" role="alert">{t("adminSecurity.lastLoginMethod")}</p>
          <p className="admin-reset-zone-desc">{t("adminSecurity.passwordLoginInfo")}</p>
        </div>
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
