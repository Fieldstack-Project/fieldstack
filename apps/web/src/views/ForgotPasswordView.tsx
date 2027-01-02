import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Alert, Button, Checkbox, FormField, Icon, Input } from '@fieldstack/controls';
import { validatePassword } from '@fieldstack/core/browser';

import { PasswordMatchHint } from '../components/PasswordMatchHint';
import { passwordProblemText, PasswordRuleList } from '../components/PasswordRuleList';
import '../styles/forgot-password.css';

// 'email': 메일 보내기(SMTP)가 아직 없어 메일을 보내지 않는다 — 안내만 보이고 관리자 복구 토큰 경로로 보낸다
type Step = 'choice' | 'email' | 'token' | 'token-newpw' | 'token-done';

interface ForgotPasswordViewProps {
  onBack: () => void;
  onRecovered?: () => void;
}

export function ForgotPasswordView({ onBack, onRecovered }: ForgotPasswordViewProps) {
  const { t } = useTranslation();
  const [step, setStep] = useState<Step>('choice');

  // ── 관리자 토큰 경로 상태 ─────────────────────────────────────
  const [tokenEmail, setTokenEmail] = useState('');
  const [tokenEmailTouched, setTokenEmailTouched] = useState(false);
  const isValidTokenEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(tokenEmail);
  const showTokenEmailError = tokenEmailTouched && !isValidTokenEmail;
  const [token, setToken] = useState('');
  const [tokenError, setTokenError] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newPwTouched, setNewPwTouched] = useState(false);
  const [confirmPw, setConfirmPw] = useState('');
  const [pwError, setPwError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  // 모든 기기에서 로그아웃 — 기본 켬 (비밀번호를 잊었거나 남이 알았을 수 있으므로). 로그인 전 화면이라 모두 끊고 새로 로그인한다.
  const [logoutAll, setLogoutAll] = useState(true);

  // ── 관리자 토큰 경로 핸들러 ───────────────────────────────────
  // 토큰 유효성 검증은 새 비밀번호 설정 단계에서 API로 처리
  const handleTokenSubmit = (e: FormEvent) => {
    e.preventDefault();
    setTokenEmailTouched(true);
    if (!isValidTokenEmail) return;
    if (!token.trim()) return;
    setTokenError('');
    setStep('token-newpw');
  };

  const handleNewPwSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setNewPwTouched(true);
    const rules = validatePassword(newPw);
    if (!rules.valid) { setPwError(t('passwordPolicy.weak', { reason: passwordProblemText(t, rules.problems) })); return; }
    if (newPw !== confirmPw) { setPwError(t('forgotPassword.errors.passwordMismatch')); return; }
    setIsSubmitting(true);
    setPwError('');
    try {
      const res = await fetch('/auth/password/recovery/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token.trim(), newPassword: newPw, logoutAllSessions: logoutAll }),
      });
      const json = await res.json() as { success: boolean; error?: string; code?: string; problems?: string[] };
      if (json.code === 'WEAK_PASSWORD') {
        setPwError(t('passwordPolicy.weak', { reason: passwordProblemText(t, json.problems ?? []) }));
        return;
      }
      if (json.code === 'INVALID_RECOVERY_TOKEN') {
        // 토큰을 잘못 적었거나 만료됨 — 다시 적을 수 있는 화면으로 (적어 둔 새 비밀번호는 그대로)
        setTokenError(t('forgotPassword.errors.invalidToken'));
        setStep('token');
        return;
      }
      if (!res.ok || !json.success) {
        setPwError(typeof json.error === 'string' ? json.error : t('forgotPassword.errors.invalidToken'));
        return;
      }
      setStep('token-done');
    } catch {
      setPwError(t('forgotPassword.errors.serverError'));
    } finally {
      setIsSubmitting(false);
    }
  };

  // ── 선택 화면 ─────────────────────────────────────────────────
  if (step === 'choice') {
    return (
      <main className="fpw-shell">
        <section className="panel fpw-panel" aria-labelledby="fpw-title">
          <div className="fpw-header">
            <Icon name="key-round" size="xl" className="fpw-icon" />
            <h1 className="fpw-title" id="fpw-title">{t('forgotPassword.title')}</h1>
            <p className="fpw-desc">{t('forgotPassword.desc')}</p>
          </div>

          <div className="fpw-choice-list">
            <button className="fpw-choice-card" type="button" onClick={() => setStep('email')}>
              <Icon name="mail" size="lg" className="fpw-choice-icon" />
              <span className="fpw-choice-body">
                <span className="fpw-choice-label">{t('forgotPassword.emailChoice')}</span>
                <span className="fpw-choice-desc">{t('forgotPassword.emailChoiceDesc')}</span>
              </span>
              <Icon name="chevron-right" size="md" className="fpw-choice-arrow" />
            </button>

            <button className="fpw-choice-card" type="button" onClick={() => setStep('token')}>
              <Icon name="ticket" size="lg" className="fpw-choice-icon" />
              <span className="fpw-choice-body">
                <span className="fpw-choice-label">{t('forgotPassword.tokenChoice')}</span>
                <span className="fpw-choice-desc">{t('forgotPassword.tokenChoiceDesc')}</span>
              </span>
              <Icon name="chevron-right" size="md" className="fpw-choice-arrow" />
            </button>
          </div>

          <Button variant="ghost" type="button" className="fpw-back-btn" onClick={onBack}>
            {t('forgotPassword.backToLogin')}
          </Button>
        </section>
      </main>
    );
  }

  // ── 이메일 경로: 아직 메일을 보낼 수 없음 → 안내 ─────────────────
  // 메일 보내기(SMTP) 기능이 생기기 전까지는 메일을 보내지 않는다. 예전에는 "전송됨"으로 보였지만 실제로는 보내지 않았다.
  if (step === 'email') {
    return (
      <main className="fpw-shell">
        <section className="panel fpw-panel" aria-labelledby="fpw-title">
          <div className="fpw-header">
            <Icon name="mail" size="xl" className="fpw-icon" />
            <h1 className="fpw-title" id="fpw-title">{t('forgotPassword.emailUnavailableTitle')}</h1>
            <p className="fpw-desc">{t('forgotPassword.emailUnavailableDesc')}</p>
          </div>

          <div className="fpw-notice">
            <p className="fpw-notice-label">{t('forgotPassword.emailUnavailableHowLabel')}</p>
            <ol className="fpw-steps">
              <li>{t('forgotPassword.emailUnavailableStep1')}</li>
              <li>{t('forgotPassword.emailUnavailableStep2')}</li>
              <li>{t('forgotPassword.emailUnavailableStep3')}</li>
            </ol>
          </div>

          <Button variant="primary" block type="button" onClick={() => setStep('token')}>
            {t('forgotPassword.goToToken')}
          </Button>

          <Button
            variant="ghost"
            type="button"
            className="fpw-back-btn"
            onClick={() => setStep('choice')}
          >
            {t('forgotPassword.back')}
          </Button>
        </section>
      </main>
    );
  }

  // ── 관리자 토큰 입력 화면 ─────────────────────────────────────
  if (step === 'token') {
    return (
      <main className="fpw-shell">
        <section className="panel fpw-panel" aria-labelledby="fpw-title">
          <div className="fpw-header">
            <Icon name="ticket" size="xl" className="fpw-icon" />
            <h1 className="fpw-title" id="fpw-title">{t('forgotPassword.tokenTitle')}</h1>
            <p className="fpw-desc">{t('forgotPassword.tokenDesc')}</p>
          </div>

          {tokenError && (
            <Alert variant="error">{tokenError}</Alert>
          )}

          <form className="stack fpw-form" onSubmit={handleTokenSubmit} noValidate>
            <FormField
              label={t('forgotPassword.accountEmail')}
              htmlFor="fpw-token-email"
              error={showTokenEmailError ? t('forgotPassword.invalidEmail') : undefined}
            >
              <Input
                id="fpw-token-email"
                type="email"
                autoComplete="email"
                placeholder="owner@fieldstack.dev"
                value={tokenEmail}
                onChange={(e) => {
                  setTokenEmail(e.target.value);
                  setTokenEmailTouched(true);
                }}
              />
            </FormField>
            <FormField label={t('forgotPassword.recoveryToken')} htmlFor="fpw-token">
              <Input
                id="fpw-token"
                type="text"
                autoComplete="off"
                placeholder="ADMIN-RECOVER-XXXX"
                value={token}
                onChange={(e) => {
                  setToken(e.target.value);
                  setTokenError('');
                }}
              />
            </FormField>
            <Button
              variant="primary"
              block
              type="submit"
              disabled={tokenEmail.trim().length === 0 || token.trim().length === 0}
            >
              {t('forgotPassword.verifyToken')}
            </Button>
          </form>

          <div className="fpw-divider" aria-hidden="true" />

          <div className="fpw-notice">
            <p className="fpw-notice-label">{t('forgotPassword.noToken')}</p>
            <p className="fpw-notice-text">{t('forgotPassword.noTokenText')}</p>
          </div>

          <Button
            variant="ghost"
            type="button"
            className="fpw-back-btn"
            onClick={() => setStep('choice')}
          >
            {t('forgotPassword.back')}
          </Button>
        </section>
      </main>
    );
  }

  // ── 새 비밀번호 설정 화면 ─────────────────────────────────────
  if (step === 'token-newpw') {
    return (
      <main className="fpw-shell">
        <section className="panel fpw-panel" aria-labelledby="fpw-title">
          <div className="fpw-header">
            <Icon name="circle-check" size="xl" className="fpw-icon" />
            <h1 className="fpw-title" id="fpw-title">{t('forgotPassword.newPasswordTitle')}</h1>
            <p className="fpw-desc">{t('forgotPassword.newPasswordDesc')}</p>
          </div>

          {pwError && (
            <Alert variant="error">{pwError}</Alert>
          )}

          <form className="stack fpw-form" onSubmit={handleNewPwSubmit} noValidate>
            <FormField label={t('forgotPassword.newPassword')} htmlFor="fpw-newpw">
              <Input
                id="fpw-newpw"
                type="password"
                autoComplete="new-password"
                placeholder="••••••••"
                value={newPw}
                onChange={(e) => {
                  setNewPw(e.target.value);
                  setNewPwTouched(true);
                  setPwError('');
                }}
                aria-describedby="fpw-pw-rules"
              />
            </FormField>
            <PasswordRuleList id="fpw-pw-rules" value={newPw} active={newPwTouched} />
            <FormField label={t('forgotPassword.confirmPassword')} htmlFor="fpw-confirmpw">
              <Input
                id="fpw-confirmpw"
                type="password"
                autoComplete="new-password"
                placeholder="••••••••"
                value={confirmPw}
                onChange={(e) => {
                  setConfirmPw(e.target.value);
                  setPwError('');
                }}
                aria-describedby="fpw-confirm-match"
              />
            </FormField>
            <PasswordMatchHint id="fpw-confirm-match" password={newPw} confirm={confirmPw} />
            <div className="fpw-logout-all">
              <Checkbox
                id="fpw-logout-all"
                checked={logoutAll}
                onChange={(e) => setLogoutAll(e.target.checked)}
                label={t('forgotPassword.logoutAll')}
                aria-describedby="fpw-logout-all-hint"
              />
              <p className="fpw-logout-all-hint" id="fpw-logout-all-hint">{t('forgotPassword.logoutAllHint')}</p>
            </div>
            <Button
              variant="primary"
              block
              type="submit"
              disabled={newPw.length === 0 || confirmPw.length === 0 || isSubmitting}
              loading={isSubmitting}
            >
              {t('forgotPassword.changePassword')}
            </Button>
          </form>
        </section>
      </main>
    );
  }

  // ── 복구 완료 화면 ────────────────────────────────────────────
  return (
    <main className="fpw-shell">
      <section className="panel fpw-panel" aria-labelledby="fpw-title">
        <div className="fpw-header">
          <Icon name="circle-check" size="xl" className="fpw-icon" />
          <h1 className="fpw-title" id="fpw-title">{t('forgotPassword.doneTitle')}</h1>
          <p className="fpw-desc">{t('forgotPassword.doneDesc')}</p>
        </div>
        <Button variant="primary" block type="button" onClick={onRecovered ?? onBack}>
          {t('forgotPassword.goToLogin')}
        </Button>
      </section>
    </main>
  );
}
