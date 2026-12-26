import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation, Trans } from 'react-i18next';

import { Alert, Button, Checkbox, FormField, Input, OtpInput } from '@fieldstack/controls';
import { validatePassword } from '@fieldstack/core/browser';

import { PasswordMatchHint } from '../components/PasswordMatchHint';
import { passwordProblemText, PasswordRuleList } from '../components/PasswordRuleList';
import { assertPasskey, originQuery, passkeyBlock, passkeyBlockText, type AddressIssue } from '../lib/passkeys';

const MAX_OTP_ATTEMPTS = 5;
const RESEND_COOLDOWN_SEC = 30;
const MAX_LOGIN_ATTEMPTS = 5;

/** 패스키 로그인이 끝나면 서버가 주는 세션 */
export interface PasskeySession {
  tokens: { accessToken: string; refreshToken: string };
  email: string;
  isAdmin: boolean;
  isTempPassword: boolean;
}

interface LoginViewProps {
  onLogin: (event: FormEvent<HTMLFormElement>) => void;
  onForgotPassword: () => void;
  pendingEmail: string | null;
  onOtpVerified: (code: string) => void;
  onOtpCancel: () => void;
  otpApiError?: string | null;
  loginError: string | null;
  loginAttempts: number;
  isLocked: boolean;
  sessionExpired: boolean;
  /** 가입이 끝나면 같은 이메일·비밀번호로 로그인 */
  onSignedUp: (email: string, password: string) => Promise<void>;
  onPasskeySignedIn: (session: PasskeySession) => void;
}

/** GET /auth/methods — 로그인 화면이 보여 줄 것 (로그인 전에도 읽을 수 있음) */
interface AuthMethods {
  passwordLogin: boolean;
  /** 예전 서버는 주지 않음 */
  passkeyLogin?: boolean;
  passkeyIssue?: AddressIssue | null;
  registration: 'off' | 'whitelist' | 'open';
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
  onSignedUp,
  onPasskeySignedIn,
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

  const canSignUp = methods !== null && methods.passwordLogin && methods.registration !== 'off';

  const passwordLogin = methods?.passwordLogin ?? true;
  // 이 주소에서 패스키를 쓸 수 없는 이유 — 서버가 본 것이 먼저, 그다음 이 브라우저
  const passkeyProblem = methods?.passkeyIssue ?? passkeyBlock(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState('');

  const signInWithPasskey = async () => {
    if (passkeyBusy) return;
    setPasskeyBusy(true);
    setPasskeyError('');
    const result = await assertPasskey<PasskeySession>(t, fetch, '/auth/passkey/login/options', '/auth/passkey/login/verify');
    setPasskeyBusy(false);
    if (result.ok) onPasskeySignedIn(result.value);
    else setPasskeyError(result.error);
  };

  const [otpCode, setOtpCode] = useState('');
  const [otpError, setOtpError] = useState('');
  const [otpAttempts, setOtpAttempts] = useState(0);
  const [resendCooldown, setResendCooldown] = useState(0);

  const step = pendingEmail ? 'otp' : signingUp && canSignUp ? 'signup' : 'credentials';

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
        className="panel login-panel"
        aria-label={step === 'otp' ? t('login.panelLabel2fa') : step === 'signup' ? t('signup.panelLabel') : t('login.panelLabelSignIn')}
      >
        <div className="login-top-label" aria-hidden="true">
          <div className="login-top-line" />
          <p className="login-top-text">
            {step === 'otp' ? t('login.step2fa') : step === 'signup' ? t('signup.step') : t('login.stepSignIn')}
          </p>
        </div>

        {step === 'signup' && methods ? (
          <SignupForm
            mode={methods.registration === 'whitelist' ? 'whitelist' : 'open'}
            onBack={() => setSigningUp(false)}
            onSignedUp={onSignedUp}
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

            {passwordLogin ? (
              <form className="stack login-form" onSubmit={onLogin} noValidate>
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
                  <Button variant="ghost" type="button" onClick={onForgotPassword}>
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

            {methods?.passkeyLogin && (
              <div className="login-passkey">
                {passwordLogin && <p className="login-passkey-or" aria-hidden="true">{t('login.or')}</p>}
                {passkeyProblem ? (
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
                )}
                {passkeyError && <p className="login-inline-error" role="alert">{passkeyError}</p>}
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

            {/* 싱글 사인온(OIDC)이 생기면 패스키 단추 옆에 — /auth/methods가 켜져 있다고 할 때만 */}
          </div>
        ) : (
          <div className="login-panel-body">
            <div className="login-otp-head">
              <span className="login-otp-icon" aria-hidden="true">🔐</span>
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

// ── 회원가입 (관리자 보안 탭에서 "화이트리스트만" 또는 "누구나"로 켰을 때) ─────────────
// 메일 서버(SMTP)가 아직 없어 이메일 확인 없이 가입되고, 계정은 "이메일 확인 안 됨"으로 남는다.
// 가입하면 같은 이메일·비밀번호로 바로 로그인한다.
function SignupForm({
  mode,
  onBack,
  onSignedUp,
}: {
  mode: 'whitelist' | 'open';
  onBack: () => void;
  onSignedUp: (email: string, password: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [touched, setTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const validation = validatePassword(password);
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const canSubmit = emailOk && validation.valid && confirm === password && !submitting;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (!emailOk) {
      setError(t('signup.errors.invalidEmail'));
      return;
    }
    if (!canSubmit) return;
    setError('');
    setSubmitting(true);
    try {
      const res = await fetch('/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: boolean; code?: string; problems?: string[] };
      if (res.status === 201 && json.success) {
        setDone(true);
        await onSignedUp(email.trim(), password);
        return;
      }
      if (json.code === 'WEAK_PASSWORD') {
        setError(t('passwordPolicy.weak', { reason: passwordProblemText(t, json.problems ?? []) }));
      } else if (res.status === 429) {
        setError(t('signup.errors.locked'));
      } else if (json.code === 'REGISTRATION_NOT_ALLOWED') {
        setError(t('signup.errors.notAllowed'));
      } else if (json.code === 'EMAIL_TAKEN') {
        setError(t('signup.errors.taken'));
      } else if (json.code === 'REGISTRATION_DISABLED') {
        setError(t('signup.errors.disabled'));
      } else if (json.code === 'EMAIL_VERIFICATION_UNAVAILABLE') {
        setError(t('signup.errors.mailUnavailable'));
      } else if (json.code === 'INVALID_INPUT') {
        setError(t('signup.errors.invalidEmail'));
      } else {
        setError(t('signup.errors.server'));
      }
    } catch {
      setError(t('signup.errors.server'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-panel-body">
      <div className="login-panel-head">
        <h2 className="title">{t('signup.title')}</h2>
        <p className="subtitle">{mode === 'whitelist' ? t('signup.subtitleWhitelist') : t('signup.subtitleOpen')}</p>
      </div>

      {error && <Alert variant="error" className="login-alert">{error}</Alert>}
      {done && !error && <Alert variant="success" className="login-alert">{t('signup.done')}</Alert>}

      <form className="stack login-form" onSubmit={handleSubmit} noValidate>
        <FormField label={t('signup.emailLabel')} htmlFor="signup-email">
          <Input
            id="signup-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => { setEmail(e.target.value); setError(''); }}
            required
          />
        </FormField>
        <FormField label={t('signup.passwordLabel')} htmlFor="signup-password">
          <Input
            id="signup-password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => { setPassword(e.target.value); setTouched(true); setError(''); }}
            placeholder="••••••••"
            aria-describedby="signup-policy"
            required
          />
        </FormField>
        <PasswordRuleList id="signup-policy" value={password} active={touched || submitted} />
        <FormField
          label={t('signup.confirmLabel')}
          htmlFor="signup-confirm"
          error={submitted && confirm.length === 0 ? t('signup.mismatch') : undefined}
        >
          <Input
            id="signup-confirm"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => { setConfirm(e.target.value); setError(''); }}
            placeholder="••••••••"
            aria-describedby="signup-confirm-match"
            required
          />
        </FormField>
        <PasswordMatchHint id="signup-confirm-match" password={password} confirm={confirm} />
        <p className="login-signup-note">{t('signup.noVerifyNote')}</p>
        <div className="actions login-actions">
          <Button variant="primary" block type="submit" disabled={!canSubmit} loading={submitting}>
            {t('signup.submit')}
          </Button>
          <Button variant="ghost" type="button" onClick={onBack}>
            {t('signup.backToLogin')}
          </Button>
        </div>
      </form>
    </div>
  );
}
