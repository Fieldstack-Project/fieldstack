import { useState, type FormEvent, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { Alert, Button, FormField, Input, RadioGroup } from '@fieldstack/controls';

import { apiFetch } from '../lib/apiFetch';
import {
  assertPasskey,
  PASSKEYS_CHANGED_EVENT,
  passkeyServerError,
  postPasskey,
  registerPasskey,
  suggestDeviceName,
  type ConfirmMethods,
  type PasskeyItem,
} from '../lib/passkeys';

import '../styles/passkeys.css';

// 패스키 등록·지우기 — 하기 전에 본인 확인을 다시 받는다 (서버가 5분짜리 증표를 줌).
// 증표는 메모리에만 두고(부모의 ref), 5분 안에는 다시 묻지 않는다.

export interface IdentityGrant {
  token: string;
  expiresAt: number;
}

type ConfirmMethod = keyof ConfirmMethods;

interface PasskeyFormProps {
  /** 없으면 등록, 있으면 이 패스키 지우기 */
  target?: PasskeyItem;
  methods: ConfirmMethods;
  grant: MutableRefObject<IdentityGrant | null>;
  onDone: () => void;
  onCancel?: () => void;
}

export function PasskeyForm({ target, methods, grant, onDone, onCancel }: PasskeyFormProps) {
  const { t } = useTranslation();
  const available = (['totp', 'password', 'passkey'] as const).filter((m) => methods[m]);
  const [name, setName] = useState(
    () => suggestDeviceName(navigator.userAgent) || t('passkeys.defaultName'),
  );
  const [method, setMethod] = useState<ConfirmMethod | null>(available[0] ?? null);
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(() => (grant.current?.expiresAt ?? 0) > Date.now());

  const methodLabel: Record<ConfirmMethod, string> = {
    password: t('passkeys.confirm.password'),
    totp: t('passkeys.confirm.totp'),
    passkey: t('passkeys.confirm.passkey'),
  };

  const forgetGrant = () => {
    grant.current = null;
    setConfirmed(false);
  };

  /** 본인 확인 증표 (있으면 그대로, 없으면 고른 방법으로 받음) */
  const identity = async (): Promise<string | null> => {
    if (grant.current && grant.current.expiresAt > Date.now()) return grant.current.token;
    if (!method) return null;
    const result =
      method === 'passkey'
        ? await assertPasskey<IdentityGrant>(
            t,
            apiFetch,
            '/auth/passkey/confirm/options',
            '/auth/passkey/confirm',
          )
        : await postPasskey<IdentityGrant>(
            t,
            apiFetch,
            '/auth/passkey/confirm',
            method === 'password' ? { password: secret } : { code: secret },
          );
    setSecret('');
    if (!result.ok) {
      setError(result.error);
      return null;
    }
    grant.current = result.value;
    setConfirmed(true);
    return result.value.token;
  };

  const run = async (token: string): Promise<{ code?: string; error: string } | null> => {
    if (!target) {
      const result = await registerPasskey(t, apiFetch, name.trim(), token);
      return result.ok ? null : result;
    }
    try {
      const res = await apiFetch(`/auth/passkey/${target.id}`, {
        method: 'DELETE',
        headers: { 'X-Identity-Token': token },
      });
      if (res.ok) return null;
      const json = (await res.json().catch(() => ({}))) as { code?: string };
      return {
        error: passkeyServerError(t, res.status, json),
        ...(json.code ? { code: json.code } : {}),
      };
    } catch {
      return { error: t('passkeys.errors.server') };
    }
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const token = await identity();
      if (!token) return;
      const failed = await run(token);
      if (failed?.code === 'IDENTITY_REQUIRED') {
        // 서버가 다시 켜졌거나 5분이 지남 — 본인 확인 칸을 다시 보여 준다
        forgetGrant();
        setError(t('passkeys.confirm.again'));
        return;
      }
      if (failed) {
        setError(failed.error);
        return;
      }
      window.dispatchEvent(new Event(PASSKEYS_CHANGED_EVENT));
      onDone();
    } finally {
      setBusy(false);
    }
  };

  const needsSecret = !confirmed && (method === 'password' || method === 'totp');
  const secretReady =
    !needsSecret || (method === 'totp' ? /^\d{6}$/.test(secret) : secret.length > 0);
  const canSubmit =
    !busy &&
    secretReady &&
    (confirmed || method !== null) &&
    (target !== undefined || name.trim().length > 0);

  return (
    <form className="passkey-form" onSubmit={(e) => void onSubmit(e)} noValidate>
      {target ? (
        <p className="passkey-note">{t('passkeys.delete.desc', { name: target.name })}</p>
      ) : (
        <FormField
          label={t('passkeys.add.name')}
          htmlFor="passkey-name"
          helpText={t('passkeys.add.nameHint')}
        >
          <Input
            id="passkey-name"
            value={name}
            maxLength={60}
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
          />
        </FormField>
      )}

      {!confirmed && available.length === 0 && (
        <Alert variant="warning">{t('passkeys.confirm.noMethod')}</Alert>
      )}
      {!confirmed && available.length > 1 && (
        <RadioGroup
          name="passkey-confirm-method"
          options={available.map((value) => ({ value, label: methodLabel[value] }))}
          value={method ?? ''}
          onChange={(value) => {
            setMethod(value as ConfirmMethod);
            setSecret('');
            setError('');
          }}
        />
      )}
      {needsSecret && (
        <FormField
          label={
            method === 'password'
              ? t('passkeys.confirm.passwordLabel')
              : t('passkeys.confirm.totpLabel')
          }
          htmlFor="passkey-confirm"
          helpText={t('passkeys.confirm.why')}
        >
          <Input
            id="passkey-confirm"
            type={method === 'password' ? 'password' : 'text'}
            inputMode={method === 'totp' ? 'numeric' : undefined}
            maxLength={method === 'totp' ? 6 : undefined}
            autoComplete={method === 'password' ? 'current-password' : 'one-time-code'}
            value={secret}
            onChange={(e) => {
              setSecret(e.target.value);
              setError('');
            }}
          />
        </FormField>
      )}
      {!confirmed && method === 'passkey' && (
        <p className="passkey-note">{t('passkeys.confirm.passkeyHint')}</p>
      )}

      {error && (
        <p className="passkey-error" role="alert">
          {error}
        </p>
      )}
      <div className="passkey-actions">
        {onCancel && (
          <Button type="button" size="sm" onClick={onCancel} disabled={busy}>
            {t('passkeys.cancel')}
          </Button>
        )}
        <Button
          type="submit"
          size="sm"
          variant={target ? 'danger' : 'primary'}
          disabled={!canSubmit}
          loading={busy}
        >
          {target ? t('passkeys.delete.submit') : t('passkeys.add.submit')}
        </Button>
      </div>
    </form>
  );
}
