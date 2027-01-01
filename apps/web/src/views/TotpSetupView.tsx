import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, Icon, Modal, OtpInput } from "@fieldstack/controls";

import { PasskeyForm } from "../components/PasskeyForm";
import { apiFetch } from "../lib/apiFetch";
import { originQuery, passkeyBlock, passkeyBlockText, type PasskeyOverview } from "../lib/passkeys";
import type { SsoNotice } from "../lib/sso";

import "../styles/change-password.css";
import "../styles/totp-setup.css";

// 2단계 인증(TOTP) 등록 — 서버가 설정 키를 주면 인증 앱에 넣고, 앱에 나온 6자리 코드로 확인한다.
// QR 그림을 그리는 라이브러리는 아직 넣지 않아서 설정 키와 otpauth 링크만 보여 준다.
// - required: 관리자가 "2단계 인증 요구"를 켜서 로그인 뒤 등록해야 앱을 쓸 수 있을 때 (전체 화면, 로그아웃만 가능)
// - optional: 스스로 등록할 때 (창)

interface Enrollment {
  secret: string;
  qrCodeUri: string;
}

interface TotpSetupProps {
  onDone: () => void;
}

function useTotpEnrollment(onDone: () => void) {
  const { t } = useTranslation();
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch("/auth/totp/enroll", { method: "POST" });
        const json = (await res.json().catch(() => ({}))) as {
          success?: boolean;
          code?: string;
          data?: Enrollment;
        };
        if (cancelled) return;
        if (json.code === "TOTP_ALREADY_ENABLED") {
          onDone();
          return;
        }
        if (!res.ok || !json.success || !json.data) {
          setError(t("totpSetup.serverError"));
          return;
        }
        setEnrollment({ secret: json.data.secret, qrCodeUri: json.data.qrCodeUri });
      } catch {
        if (!cancelled) setError(t("totpSetup.serverError"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // 창을 열 때 한 번만 등록을 시작한다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const confirm = async (value: string) => {
    if (value.length !== 6 || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await apiFetch("/auth/totp/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: value }),
      });
      if (res.ok) {
        onDone();
        return;
      }
      setCode("");
      setError(res.status === 400 ? t("totpSetup.wrongCode") : t("totpSetup.serverError"));
    } catch {
      setError(t("totpSetup.serverError"));
    } finally {
      setSubmitting(false);
    }
  };

  const copySecret = async () => {
    if (!enrollment) return;
    try {
      await navigator.clipboard.writeText(enrollment.secret);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* 복사를 막은 브라우저 — 키는 화면에 그대로 있음 */
    }
  };

  return { enrollment, code, setCode, error, setError, loading, submitting, copied, confirm, copySecret };
}

function TotpSetupBody({ state }: { state: ReturnType<typeof useTotpEnrollment> }) {
  const { t } = useTranslation();
  const { enrollment, code, setCode, error, setError, loading, submitting, copied, confirm, copySecret } = state;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void confirm(code);
  };

  if (loading) return <p className="cpw-desc">{t("totpSetup.loading")}</p>;
  if (!enrollment) return error ? <Alert variant="error">{error}</Alert> : null;

  return (
    <form className="stack cpw-form" onSubmit={onSubmit} noValidate>
      <p className="totp-step">{t("totpSetup.step1")}</p>
      <div className="totp-secret-box">
        <span className="totp-secret-label">{t("totpSetup.secretLabel")}</span>
        <code className="totp-secret" aria-label={t("totpSetup.secretLabel")}>
          {enrollment.secret.replace(/(.{4})/g, "$1 ").trim()}
        </code>
        <div className="totp-secret-actions">
          <Button type="button" size="sm" onClick={() => void copySecret()}>
            {copied ? t("totpSetup.copied") : t("totpSetup.copy")}
          </Button>
          <a className="totp-link" href={enrollment.qrCodeUri}>
            {t("totpSetup.openLink")}
          </a>
        </div>
      </div>
      <p className="totp-step">{t("totpSetup.step2")}</p>
      <OtpInput
        length={6}
        value={code}
        onChange={(value: string) => {
          setCode(value);
          setError("");
          if (value.length === 6) void confirm(value);
        }}
        error={error || undefined}
        disabled={submitting}
      />
      <Button variant="primary" block type="submit" disabled={code.length < 6 || submitting} loading={submitting}>
        {t("totpSetup.confirm")}
      </Button>
    </form>
  );
}

/** 이 부품이 보일 때 TOTP 등록을 시작한다 */
function TotpSetupInline({ onDone }: TotpSetupProps) {
  return <TotpSetupBody state={useTotpEnrollment(onDone)} />;
}

/**
 * 로그인 뒤 등록이 필요할 때 — 전체 화면. 등록하거나 로그아웃만 할 수 있다.
 * 패스키 로그인이 켜져 있으면 인증 앱(TOTP)과 패스키 가운데 고른다. 꺼져 있으면 바로 TOTP.
 */
export function TotpSetupRequiredView({
  onDone,
  onLogout,
  ssoNotice,
}: TotpSetupProps & {
  onLogout: () => void;
  /** 패스키를 등록하려고 싱글 사인온으로 본인 확인을 하고 돌아왔으면 그 결과 */
  ssoNotice: SsoNotice | null;
}) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<"totp" | "passkey" | null>(ssoNotice ? "passkey" : null);
  const [passkeys, setPasskeys] = useState<PasskeyOverview | null>(null);

  useEffect(() => {
    let cancelled = false;
    void apiFetch(`/auth/passkey${originQuery()}`)
      .then((res) => res.json() as Promise<{ success?: boolean; data?: PasskeyOverview }>)
      .then((json) => {
        if (cancelled) return;
        if (json.success && json.data?.enabled) setPasskeys(json.data);
        else setChoice("totp");
      })
      .catch(() => { if (!cancelled) setChoice("totp"); });
    return () => { cancelled = true; };
  }, []);

  const block = passkeys ? passkeyBlock(passkeys.site) : null;
  return (
    <main className="cpw-shell">
      <section className="panel cpw-panel" aria-labelledby="totp-title">
        <div className="cpw-header">
          <Icon name="shield-check" size="xl" className="cpw-icon" />
          <h1 className="cpw-title" id="totp-title">{t("totpSetup.titleRequired")}</h1>
          <p className="cpw-desc">{passkeys ? t("totpSetup.descRequiredChoice") : t("totpSetup.descRequired")}</p>
        </div>
        {!choice && !passkeys && <p className="cpw-desc">{t("totpSetup.loading")}</p>}
        {!choice && passkeys && (
          <div className="mfa-choice">
            <Button variant="primary" block type="button" disabled={block !== null} onClick={() => setChoice("passkey")}>
              {t("totpSetup.choosePasskey")}
            </Button>
            <p className="passkey-note">
              {block ? passkeyBlockText(t, block, passkeys.site) : t("totpSetup.choosePasskeyDesc")}
            </p>
            <Button block type="button" onClick={() => setChoice("totp")}>
              {t("totpSetup.chooseTotp")}
            </Button>
            <p className="passkey-note">{t("totpSetup.chooseTotpDesc")}</p>
          </div>
        )}
        {choice === "totp" && <TotpSetupInline onDone={onDone} />}
        {choice === "passkey" && passkeys && (
          <>
            {ssoNotice && (
              <p className={ssoNotice.ok ? "passkey-done" : "passkey-error"} role={ssoNotice.ok ? "status" : "alert"}>
                {ssoNotice.text}
              </p>
            )}
            <PasskeyForm methods={passkeys.confirmMethods} onDone={onDone} />
          </>
        )}
        <div className="totp-footer">
          {choice && passkeys && (
            <Button variant="ghost" type="button" onClick={() => setChoice(null)}>
              {t("totpSetup.chooseAgain")}
            </Button>
          )}
          <Button variant="ghost" type="button" onClick={onLogout}>
            {t("totpSetup.logout")}
          </Button>
        </div>
      </section>
    </main>
  );
}

/** 스스로 등록할 때 — 창 */
export function TotpSetupModal({ onDone, onClose }: TotpSetupProps & { onClose: () => void }) {
  const { t } = useTranslation();
  const state = useTotpEnrollment(onDone);
  return (
    <Modal
      open
      onClose={onClose}
      title={t("totpSetup.titleOptional")}
      size="sm"
      footer={<Button type="button" onClick={onClose}>{t("totpSetup.close")}</Button>}
    >
      <p className="cpw-desc">{t("totpSetup.descOptional")}</p>
      <TotpSetupBody state={state} />
    </Modal>
  );
}
