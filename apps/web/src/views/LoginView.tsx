import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation, Trans } from 'react-i18next';

import { Alert, Button, Checkbox, FormField, Icon, Input, OtpInput } from '@fieldstack/controls';

import { InviteSignup, SignupForm } from '../components/SignupForm';
import { SsoButton } from '../components/SsoButton';
import {
  assertPasskey,
  originQuery,
  passkeyBlock,
  passkeyBlockText,
  type AddressIssue,
  type PasskeySession,
} from '../lib/passkeys';
import type { SsoInfo } from '../lib/sso';

const MAX_OTP_ATTEMPTS = 5;
const RESEND_COOLDOWN_SEC = 30;
const MAX_LOGIN_ATTEMPTS = 5;

interface LoginViewProps {
  /** remember: "로그인 상태 유지"를 골랐는지 */
  onLogin: (event: FormEvent<HTMLFormElement>, remember: boolean) => void;
  onForgotPassword: () => void;
  pendingEmail: string | null;
  onOtpVerified: (code: string) => void;
  onOtpCancel: () => void;
  otpApiError?: string | null;
  loginError: string | null;
  loginAttempts: number;
  isLocked: boolean;
  sessionExpired: boolean;
  /** 초대 링크(#invite/<토큰>)로 들어왔으면 그 토큰 — 로그인 대신 가입 화면을 보여 준다 */
  inviteToken: string | null;
  onLeaveInvite: () => void;
  /** 가입이 끝나면 같은 이메일·비밀번호로 로그인. 로그인까지 되면 true */
  onSignedUp: (email: string, password: string) => Promise<boolean>;
  onPasskeySignedIn: (session: PasskeySession, remember?: boolean) => void;
  /** 싱글 사인온에서 돌아왔지만 로그인하지 못한 이유 */
  ssoError: string | null;
  /** 싱글 사인온에서 돌아온 뒤 열 화면 (해시) */
  ssoReturnTo: string;
}

/** GET /auth/methods — 로그인 화면이 보여 줄 것 (로그인 전에도 읽을 수 있음) */
interface AuthMethods {
  passwordLogin: boolean;
  /** 예전 서버는 주지 않음 */
  passkeyLogin?: boolean;
  passkeyIssue?: AddressIssue | null;
  /** 싱글 사인온 단추. 꺼져 있으면 null */
  oidc?: SsoInfo | null;
  registration: boolean;
  emailVerification: boolean;
}

export function LoginView({
  onLogin,
  onForgotPassword,
  pendingEmail,
  onOtpVerified,
  onOtpCancel,
  otpApiError,
  loginError,
  loginAttempts,
  isLocked,
  sessionExpired,
  inviteToken,
  onLeaveInvite,
  onSignedUp,
  onPasskeySignedIn,
  ssoError,
  ssoReturnTo,
}: LoginViewProps) {
  const { t } = useTranslation();
  const [remember, setRemember] = useState(false);
  const [methods, setMethods] = useState<AuthMethods | null>(null);
  const [signingUp, setSigningUp] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`/auth/methods${originQuery()}`)
      .then((res) => res.json() as Promise<{ success?: boolean; data?: AuthMethods }>)
      .then((json) => {
        if (!cancelled && json.success && json.data) setMethods(json.data);
      })
      .catch(() => { /* 예전 서버 — 가입 링크를 보이지 않음 */ });
    return () => { cancelled = true; };
  }, []);

  const canSignUp = methods?.registration === true;

  const passwordLogin = methods?.passwordLogin ?? true;
  // 이 주소에서 패스키를 쓸 수 없는 이유 — 서버가 본 것이 먼저, 그다음 이 브라우저
  const passkeyProblem = methods?.passkeyIssue ?? passkeyBlock();
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState('');

  const signInWithPasskey = async () => {
    if (passkeyBusy) return;
    setPasskeyBusy(true);
    setPasskeyError('');
    const result = await assertPasskey<PasskeySession>(t, fetch, '/auth/passkey/login/options', '/auth/passkey/login/verify', { remember });
    setPasskeyBusy(false);
    if (result.ok) onPasskeySignedIn(result.value, remember);
    else setPasskeyError(result.error);
  };

  const [otpCode, setOtpCode] = useState('');
  const [otpError, setOtpError] = useState('');
  const [otpAttempts, setOtpAttempts] = useState(0);
  const [resendCooldown, setResendCooldown] = useState(0);

  const step = pendingEmail
    ? 'otp'
    : inviteToken !== null || (signingUp && canSignUp)
      ? 'signup'
      : 'credentials';

  useEffect(() => {
    if (step === 'otp') {
      setOtpCode('');
      setOtpError('');
      setOtpAttempts(0);
      setResendCooldown(0);
    }
  }, [step]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setTimeout(() => setResendCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [resendCooldown]);

  const otpLocked = otpAttempts >= MAX_OTP_ATTEMPTS;

  const verifyOtp = (value: string) => {
    // OTP 검증은 App(main.tsx)에서 API로 처리
    onOtpVerified(value);
  };

  const handleOtpChange = (value: string) => {
    setOtpCode(value);
    setOtpError('');
    if (value.length === 6) verifyOtp(value);
  };

  const handleOtpSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (otpCode.length === 6) verifyOtp(otpCode);
  };

  const handleResend = () => {
    setResendCooldown(RESEND_COOLDOWN_SEC);
    setOtpError('');
    setOtpAttempts(0);
    setOtpCode('');
  };

  // 잠금 직전 경고 (3회 이상 실패 시 표시)
  const showAttemptsWarning = !isLocked && loginAttempts >= 3 && !loginError;

  return (
    <>
      <section className="login-showcase" aria-hidden="true">
        <div className="showcase-kicker">{t('login.showcaseKicker')}</div>
        <h1 className="showcase-title">{t('login.showcaseTitle')}</h1>
        <p className="showcase-copy">{t('login.showcaseCopy')}</p>
        <ul className="showcase-points">
          <li>{t('login.showcasePoint1')}</li>
          <li>{t('login.showcasePoint2')}</li>
          <li>{t('login.showcasePoint3')}</li>
        </ul>
      </section>

      <section
        className={`panel login-panel ${step === 'signup' ? 'login-panel-signup' : ''}`}
        aria-label={step === 'otp' ? t('login.panelLabel2fa') : step === 'signup' ? t('signup.panelLabel') : t('login.panelLabelSignIn')}
      >
        <div className="login-top-label" aria-hidden="true">
          <div className="login-top-line" />
          <p className="login-top-text">
            {step === 'otp' ? t('login.step2fa') : step === 'signup' ? t('signup.step') : t('login.stepSignIn')}
          </p>
        </div>

        {step === 'signup' && inviteToken !== null ? (
          <InviteSignup
            token={inviteToken}
            onBack={onLeaveInvite}
            onSignedUp={onSignedUp}
            onPasskeySignedIn={onPasskeySignedIn}
          />
        ) : step === 'signup' ? (
          <SignupForm
            onBack={() => setSigningUp(false)}
            onSignedUp={onSignedUp}
            onPasskeySignedIn={onPasskeySignedIn}
          />
        ) : step === 'credentials' ? (
          <div className="login-panel-body">
            <div className="login-panel-head">
              <h2 className="title">{t('login.welcomeBack')}</h2>
              <p className="subtitle">{t('login.subtitle')}</p>
            </div>

            {/* 잠금 알림 */}
            {isLocked && (
              <Alert variant="error" className="login-alert">
                {t('login.errors.tooManyAttempts')}
              </Alert>
            )}
            {ssoError && (
              <Alert variant="error" className="login-alert">
                {ssoError}
              </Alert>
            )}

            {passwordLogin ? (
              <form className="stack login-form" onSubmit={(e) => onLogin(e, remember)} noValidate>
                <FormField label={t('login.emailLabel')} htmlFor="login-email">
                  <Input
                    id="login-email"
                    type="email"
                    name="email"
                    placeholder="owner@fieldstack.dev"
                    autoComplete="email"
                    required
                    disabled={isLocked}
                  />
                </FormField>
                <FormField label={t('login.passwordLabel')} htmlFor="login-password">
                  <Input
                    id="login-password"
                    type="password"
                    name="password"
                    placeholder="••••••••"
                    autoComplete="current-password"
                    required
                    disabled={isLocked}
                  />
                </FormField>
                <div className="login-row">
                  <Checkbox
                    checked={remember}
                    onChange={(e) => setRemember(e.target.checked)}
                    label={t('login.rememberMe')}
                    disabled={isLocked}
                  />
                  <Button variant="ghost" size="sm" type="button" onClick={onForgotPassword}>
                    {t('login.forgotPassword')}
                  </Button>
                </div>
                <div className="actions login-actions">
                  <Button variant="primary" block type="submit" disabled={isLocked}>
                    {t('login.signInButton')}
                  </Button>
                  {sessionExpired && (
                    <p className="login-inline-warn" role="status">{t('login.errors.sessionExpired')}</p>
                  )}
                  {!isLocked && loginError && (
                    <p className="login-inline-error" role="alert">{loginError}</p>
                  )}
                  {showAttemptsWarning && (
                    <p className="login-inline-warn">
                      {t('login.errors.attemptsWarning', { n: loginAttempts, max: MAX_LOGIN_ATTEMPTS })}
                    </p>
                  )}
                </div>
              </form>
            ) : (
              sessionExpired && <p className="login-inline-warn" role="status">{t('login.errors.sessionExpired')}</p>
            )}

            {(methods?.passkeyLogin || methods?.oidc) && (
              <div className="login-passkey">
                {passwordLogin && <p className="login-passkey-or" aria-hidden="true">{t('login.or')}</p>}
                {/* 비밀번호 로그인이 꺼져 있으면 위의 폼이 없으므로 여기에 */}
                {!passwordLogin && (
                  <div className="login-row">
                    <Checkbox
                      checked={remember}
                      onChange={(e) => setRemember(e.target.checked)}
                      label={t('login.rememberMe')}
                    />
                  </div>
                )}
                {methods.passkeyLogin && (passkeyProblem ? (
                  <p className="login-passkey-hint">{passkeyBlockText(t, passkeyProblem)}</p>
                ) : (
                    <Button
                      variant={passwordLogin ? undefined : 'primary'}
                      block
                      type="button"
                      loading={passkeyBusy}
                      disabled={passkeyBusy}
                      onClick={() => void signInWithPasskey()}
                    >
                      {t('login.passkeyButton')}
                    </Button>
                ))}
                {passkeyError && <p className="login-inline-error" role="alert">{passkeyError}</p>}
                {methods.oidc && (
                  <SsoButton
                    info={methods.oidc}
                    body={{ remember }}
                    returnTo={ssoReturnTo}
                    primary={!passwordLogin && (!methods.passkeyLogin || passkeyProblem !== null)}
                  />
                )}
              </div>
            )}

            {canSignUp && (
              <p className="login-signup-row">
                {t('login.noAccount')}{' '}
                <Button variant="ghost" type="button" onClick={() => setSigningUp(true)}>
                  {t('login.signUpLink')}
                </Button>
              </p>
            )}


          </div>
        ) : (
          <div className="login-panel-body">
            <div className="login-otp-head">
              <Icon name="shield-check" size="xl" className="login-otp-icon" />
              <h2 className="title">{t('login.otpTitle')}</h2>
              <p className="subtitle">
                <Trans
                  i18nKey="login.otpSubtitle"
                  values={{ email: pendingEmail }}
                  components={{ strong: <strong /> }}
                />
              </p>
            </div>
            <form className="stack login-otp-form" onSubmit={handleOtpSubmit} noValidate>
              <OtpInput
                length={6}
                value={otpCode}
                onChange={handleOtpChange}
                error={otpApiError || otpError || undefined}
                disabled={otpLocked}
              />
              {!otpLocked && (
                <Button variant="primary" block type="submit" disabled={otpCode.length < 6}>
                  {t('login.otpVerify')}
                </Button>
              )}
              <div className="login-otp-footer">
                {!otpLocked && (
                  <Button
                    variant="ghost"
                    type="button"
                    onClick={handleResend}
                    disabled={resendCooldown > 0}
                  >
                    {resendCooldown > 0
                      ? t('login.otpResendCooldown', { sec: resendCooldown })
                      : t('login.otpResend')}
                  </Button>
                )}
                <Button variant="ghost" type="button" onClick={onOtpCancel}>
                  {t('login.otpBackToLogin')}
                </Button>
              </div>
            </form>
          </div>
        )}
      </section>
    </>
  );
}
