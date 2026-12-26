import { useEffect, useState, type FormEvent } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { Alert, Button, FormField, Input, RadioGroup } from '@fieldstack/controls';
import { validatePassword } from '@fieldstack/core/browser';

import type { InviteInfo } from '../lib/inviteLinks';
import {
  createPasskey,
  passkeyBlock,
  passkeyBlockText,
  suggestDeviceName,
  type PasskeySession,
} from '../lib/passkeys';
import { PasswordMatchHint } from './PasswordMatchHint';
import { passwordProblemText, PasswordRuleList } from './PasswordRuleList';
import { SsoButton } from './SsoButton';

// 가입 화면 — 스스로 가입(보안 탭 "회원가입" 켬)과 초대 링크 가입이 함께 쓴다.
// 메일 서버(SMTP)가 아직 없어 이메일 확인 없이 가입되고, 관리자가 이메일을 정한 초대만 "확인됨"이 된다.
// 비밀번호로 가입하면 같은 이메일·비밀번호로 바로 로그인하고, 패스키로 가입하면 서버가 준 세션으로 들어간다.

const SIGNUP_ERRORS: Record<string, string> = {
  EMAIL_TAKEN: 'signup.errors.taken',
  REGISTRATION_DISABLED: 'signup.errors.disabled',
  EMAIL_VERIFICATION_UNAVAILABLE: 'signup.errors.mailUnavailable',
  INVALID_INPUT: 'signup.errors.invalidInput',
  PASSWORD_LOGIN_DISABLED: 'signup.errors.passwordOff',
  INVITE_INVALID: 'signup.errors.inviteInvalid',
  INVITE_EXPIRED: 'signup.errors.inviteExpired',
  INVITE_USED_UP: 'signup.errors.inviteUsedUp',
  INVITE_REVOKED: 'signup.errors.inviteRevoked',
  INVITE_EMAIL_MISMATCH: 'signup.errors.inviteEmail',
};

function signupError(
  t: TFunction,
  status: number,
  body: { code?: string; problems?: string[] },
): string {
  if (status === 429) return t('signup.errors.locked');
  if (body.code === 'WEAK_PASSWORD')
    return t('passwordPolicy.weak', { reason: passwordProblemText(t, body.problems ?? []) });
  return t(SIGNUP_ERRORS[body.code ?? ''] ?? 'signup.errors.server');
}

interface SignupResultProps {
  onBack: () => void;
  /** 가입이 끝나면 같은 이메일·비밀번호로 로그인. 로그인까지 되면 true */
  onSignedUp: (email: string, password: string) => Promise<boolean>;
  onPasskeySignedIn: (session: PasskeySession) => void;
}

interface SignupFormProps extends SignupResultProps {
  invite?: InviteInfo & { token: string };
}

/** 초대 링크로 들어온 사람: 링크를 먼저 확인하고, 쓸 수 있으면 가입 칸을 보여 준다 */
export function InviteSignup({ token, ...rest }: SignupResultProps & { token: string }) {
  const { t } = useTranslation();
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setInfo(null);
    setError('');
    const check = async () => {
      try {
        const res = await fetch('/auth/invite/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        });
        const json = (await res.json().catch(() => ({}))) as { code?: string; data?: InviteInfo };
        if (cancelled) return;
        if (res.ok && json.data) setInfo(json.data);
        else setError(signupError(t, res.status, token ? json : { code: 'INVITE_INVALID' }));
      } catch {
        if (!cancelled) setError(t('signup.errors.server'));
      }
    };
    void check();
    return () => {
      cancelled = true;
    };
    // 언어가 바뀌어도 다시 확인하지 않는다 (시도 제한에 세지 않게)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  if (info) return <SignupForm invite={{ ...info, token }} {...rest} />;
  return (
    <div className="login-panel-body">
      <div className="login-panel-head">
        <h2 className="title">{t('signup.inviteTitle')}</h2>
        {!error && <p className="subtitle">{t('signup.inviteChecking')}</p>}
      </div>
      {error && (
        <Alert variant="error" className="login-alert">
          {error}
        </Alert>
      )}
      {error && (
        <div className="login-form login-invite-back">
          <Button block type="button" onClick={rest.onBack}>
            {t('signup.backToLogin')}
          </Button>
        </div>
      )}
    </div>
  );
}

export function SignupForm({ invite, onBack, onSignedUp, onPasskeySignedIn }: SignupFormProps) {
  const { t } = useTranslation();
  const [email, setEmail] = useState(invite?.email ?? '');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [touched, setTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // 패스키 가입은 초대 링크에서만. 이 주소·브라우저에서 안 되면 이유를 보여 준다
  const passwordOn = invite?.passwordLogin ?? true;
  const passkeyOn = invite?.passkeyLogin ?? false;
  const passkeyProblem = passkeyOn ? (invite?.passkeyIssue ?? passkeyBlock()) : null;
  const passkeyReady = passkeyOn && !passkeyProblem;
  const [method, setMethod] = useState<'password' | 'passkey'>(passwordOn ? 'password' : 'passkey');
  const stuck = !passwordOn && !passkeyReady;
  // 초대 링크: 공급자 화면에 갔다 와서 가입한다 (이메일·이름은 공급자가 알려 준 것을 씀)
  const sso = invite?.oidc ?? null;

  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const passwordOk = validatePassword(password).valid && confirm === password;
  const canSubmit =
    emailOk &&
    name.trim().length > 0 &&
    (method === 'passkey' || passwordOk) &&
    !submitting &&
    !done;

  const person = () => ({
    ...(invite ? { token: invite.token } : {}),
    email: email.trim(),
    displayName: name.trim(),
  });

  const signUpWithPassword = async () => {
    try {
      const res = await fetch(invite ? '/auth/invite/register' : '/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...person(), password }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        code?: string;
        problems?: string[];
        data?: { email: string };
      };
      if (res.status !== 201 || !json.data) {
        setError(signupError(t, res.status, json));
        return;
      }
      setDone(true);
      // 저장된 이메일(소문자)로 로그인한다. 로그인만 안 됐으면 로그인 화면이 이유를 보여 준다
      if (!(await onSignedUp(json.data.email, password))) onBack();
    } catch {
      setError(t('signup.errors.server'));
    }
  };

  const signUpWithPasskey = async () => {
    const result = await createPasskey<PasskeySession>(t, fetch, {
      optionsUrl: '/auth/invite/passkey/options',
      optionsBody: person(),
      verifyUrl: '/auth/invite/passkey/verify',
      verifyBody: {
        token: invite?.token,
        name: suggestDeviceName(navigator.userAgent) || t('passkeys.defaultName'),
      },
    });
    if (!result.ok) {
      const key = SIGNUP_ERRORS[result.code ?? ''];
      setError(key ? t(key) : result.error);
      return;
    }
    setDone(true);
    onPasskeySignedIn(result.value);
  };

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
    await (method === 'passkey' ? signUpWithPasskey() : signUpWithPassword());
    setSubmitting(false);
  };

  return (
    <div className="login-panel-body">
      <div className="login-panel-head">
        <h2 className="title">{invite ? t('signup.inviteTitle') : t('signup.title')}</h2>
        <p className="subtitle">{invite ? t('signup.inviteSubtitle') : t('signup.subtitle')}</p>
      </div>

      {error && (
        <Alert variant="error" className="login-alert">
          {error}
        </Alert>
      )}
      {done && !error && (
        <Alert variant="success" className="login-alert">
          {t('signup.done')}
        </Alert>
      )}
      {stuck && passkeyProblem && !sso && (
        <Alert variant="warning" className="login-alert">
          {t('signup.passkeyOnly')} {passkeyBlockText(t, passkeyProblem)}
        </Alert>
      )}

      {invite && sso && (
        <div className="login-passkey">
          <SsoButton
            info={sso}
            body={{ inviteToken: invite.token }}
            returnTo="#login"
            signup
            primary={stuck}
          />
          {invite.email && <p className="login-passkey-hint">{t('sso.inviteEmail', { email: invite.email })}</p>}
          {!stuck && <p className="login-passkey-or" aria-hidden="true">{t('login.or')}</p>}
        </div>
      )}
      {stuck ? (
        <div className="login-form login-invite-back">
          <Button block type="button" onClick={onBack}>
            {t('signup.backToLogin')}
          </Button>
        </div>
      ) : (
        <form className="stack login-form" onSubmit={(e) => void handleSubmit(e)} noValidate>
          <FormField
            label={t('signup.emailLabel')}
            htmlFor="signup-email"
            helpText={invite?.email ? t('signup.emailFixed') : undefined}
          >
            <Input
              id="signup-email"
              type="email"
              autoComplete="email"
              value={email}
              readOnly={Boolean(invite?.email)}
              onChange={(e) => {
                setEmail(e.target.value);
                setError('');
              }}
              required
            />
          </FormField>
          <FormField label={t('signup.nameLabel')} htmlFor="signup-name">
            <Input
              id="signup-name"
              autoComplete="name"
              maxLength={60}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setError('');
              }}
              required
            />
          </FormField>

          {passwordOn && passkeyReady && (
            <RadioGroup
              name="signup-method"
              label={t('signup.methodLabel')}
              options={[
                { value: 'password', label: t('signup.methodPassword') },
                { value: 'passkey', label: t('signup.methodPasskey') },
              ]}
              value={method}
              onChange={(value) => {
                setMethod(value === 'passkey' ? 'passkey' : 'password');
                setError('');
              }}
            />
          )}
          {method === 'passkey' && (
            <p className="login-signup-note">
              {passwordOn ? t('signup.passkeyHint') : t('signup.passkeyOnlyHint')}
            </p>
          )}

          {method === 'password' && (
            <>
              <FormField label={t('signup.passwordLabel')} htmlFor="signup-password">
                <Input
                  id="signup-password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setTouched(true);
                    setError('');
                  }}
                  placeholder="••••••••"
                  aria-describedby="signup-policy"
                  required
                />
              </FormField>
              <PasswordRuleList
                id="signup-policy"
                value={password}
                active={touched || submitted}
              />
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
                  onChange={(e) => {
                    setConfirm(e.target.value);
                    setError('');
                  }}
                  placeholder="••••••••"
                  aria-describedby="signup-confirm-match"
                  required
                />
              </FormField>
              <PasswordMatchHint
                id="signup-confirm-match"
                password={password}
                confirm={confirm}
              />
            </>
          )}
          {passwordOn && passkeyProblem && (
            <p className="login-signup-note">
              {t('signup.passkeyUnavailable')} {passkeyBlockText(t, passkeyProblem)}
            </p>
          )}
          {!invite?.email && <p className="login-signup-note">{t('signup.noVerifyNote')}</p>}
          <div className="actions login-actions">
            <Button
              variant="primary"
              block
              type="submit"
              disabled={!canSubmit}
              loading={submitting}
            >
              {method === 'passkey' ? t('signup.submitPasskey') : t('signup.submit')}
            </Button>
            <Button variant="ghost" type="button" onClick={onBack}>
              {t('signup.backToLogin')}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
