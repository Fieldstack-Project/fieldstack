import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { validatePassword } from "@fieldstack/core/browser";

import { PasswordMatchHint } from "../components/PasswordMatchHint";
import { passwordProblemText, PasswordRuleList } from "../components/PasswordRuleList";
import { apiFetch } from "../lib/apiFetch";

import { Alert, Button, Checkbox, FormField, Icon, Input } from "@fieldstack/controls";

import "../styles/change-password.css";

interface ChangePasswordViewProps {
  isFirstLogin: boolean;
  /** 바꾼 뒤: 끊은 다른 기기 세션 수 */
  onChanged: (revokedSessions: number) => void;
  /** 직접 들어온 경우(첫 로그인 강제 변경이 아닐 때) 돌아가기 */
  onCancel?: () => void;
}

interface FieldState {
  value: string;
  touched: boolean;
}

export function ChangePasswordView({ isFirstLogin, onChanged, onCancel }: ChangePasswordViewProps) {
  const { t } = useTranslation();
  const [current, setCurrent] = useState<FieldState>({ value: "", touched: false });
  const [next, setNext] = useState<FieldState>({ value: "", touched: false });
  const [confirm, setConfirm] = useState<FieldState>({ value: "", touched: false });
  const [submitted, setSubmitted] = useState(false);
  const [apiError, setApiError] = useState("");
  // 다른 기기에서 모두 로그아웃 — 기본 켬 (비밀번호를 바꾸는 흔한 이유가 "남이 알았을 수 있음"이고,
  // 켜도 내 다른 기기에서 다시 로그인하면 될 뿐이라). 이 기기 로그인은 그대로 남는다.
  const [logoutOthers, setLogoutOthers] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const nextValidation = validatePassword(next.value);
  const confirmMismatch = confirm.value !== next.value;

  const showCurrentError = (current.touched || submitted) && current.value.length === 0;
  const showConfirmError = (confirm.touched || submitted) && confirmMismatch;

  const canSubmit = current.value.length > 0 && nextValidation.valid && !confirmMismatch;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (!canSubmit) return;
    setApiError("");
    setIsSubmitting(true);
    try {
      const res = await apiFetch("/auth/password/change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          currentPassword: current.value,
          newPassword: next.value,
          logoutOtherSessions: logoutOthers,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        code?: string;
        problems?: string[];
        data?: { revokedSessions?: number };
      };
      if (json.code === "WEAK_PASSWORD") {
        // 서버도 같은 규칙(core validatePassword)으로 검사한다 — 화면 검사를 거쳤다면 보통 오지 않음
        setApiError(t("passwordPolicy.weak", { reason: passwordProblemText(t, json.problems ?? []) }));
        return;
      }
      if (res.status === 403) {
        setApiError(t('changePassword.wrongCurrent'));
        return;
      }
      if (res.status === 429) {
        setApiError(t('changePassword.locked'));
        return;
      }
      if (!res.ok || !json.success) {
        setApiError(t('changePassword.serverError'));
        return;
      }
      onChanged(json.data?.revokedSessions ?? 0);
    } catch {
      setApiError(t('changePassword.serverError'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <main className="cpw-shell">
      <section className="panel cpw-panel" aria-labelledby="cpw-title">
        <div className="cpw-header">
          <Icon name="key-round" size="xl" className="cpw-icon" />
          <h1 className="cpw-title" id="cpw-title">
            {isFirstLogin ? t('changePassword.titleFirst') : t('changePassword.titleChange')}
          </h1>
          <p className="cpw-desc">
            {isFirstLogin ? t('changePassword.descFirst') : t('changePassword.descChange')}
          </p>
        </div>

        {apiError && <Alert variant="error">{apiError}</Alert>}

        <form className="stack cpw-form" onSubmit={handleSubmit} noValidate>
          <FormField
            label={isFirstLogin ? t('changePassword.tempPassword') : t('changePassword.currentPassword')}
            htmlFor="cpw-current"
            error={showCurrentError ? t('changePassword.required') : undefined}
          >
            <Input
              id="cpw-current"
              type="password"
              autoComplete="current-password"
              value={current.value}
              onChange={(e) => setCurrent({ value: e.target.value, touched: true })}
              placeholder="••••••••"
            />
          </FormField>

          <FormField label={t('changePassword.newPassword')} htmlFor="cpw-next">
            <Input
              id="cpw-next"
              type="password"
              autoComplete="new-password"
              value={next.value}
              onChange={(e) => setNext({ value: e.target.value, touched: true })}
              placeholder="••••••••"
              aria-describedby="cpw-policy"
            />
          </FormField>

          <PasswordRuleList id="cpw-policy" value={next.value} active={next.touched || submitted} />

          <FormField
            label={t('changePassword.confirmPassword')}
            htmlFor="cpw-confirm"
            error={showConfirmError && confirm.value.length === 0 ? t('changePassword.mismatch') : undefined}
          >
            <Input
              id="cpw-confirm"
              type="password"
              autoComplete="new-password"
              value={confirm.value}
              onChange={(e) => setConfirm({ value: e.target.value, touched: true })}
              placeholder="••••••••"
              aria-describedby="cpw-confirm-match"
            />
          </FormField>
          <PasswordMatchHint id="cpw-confirm-match" password={next.value} confirm={confirm.value} />

          <div className="cpw-logout-others">
            <Checkbox
              id="cpw-logout-others"
              checked={logoutOthers}
              onChange={(e) => setLogoutOthers(e.target.checked)}
              label={t('changePassword.logoutOthers')}
              aria-describedby="cpw-logout-others-hint"
            />
            <p className="cpw-logout-others-hint" id="cpw-logout-others-hint">{t('changePassword.logoutOthersHint')}</p>
          </div>

          <Button variant="primary" block type="submit" disabled={isSubmitting} loading={isSubmitting}>
            {t('changePassword.changeButton')}
          </Button>
          {!isFirstLogin && onCancel && (
            <Button variant="ghost" block type="button" onClick={onCancel}>
              {t('changePassword.cancel')}
            </Button>
          )}
        </form>
      </section>
    </main>
  );
}
