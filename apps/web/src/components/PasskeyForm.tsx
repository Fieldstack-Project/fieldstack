import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button, FormField, Input } from '@fieldstack/controls';

import { apiFetch } from '../lib/apiFetch';
import {
  PASSKEYS_CHANGED_EVENT,
  passkeyServerError,
  registerPasskey,
  suggestDeviceName,
  type ConfirmMethods,
  type PasskeyItem,
} from '../lib/passkeys';
import { IdentityFields, useIdentityConfirm } from './IdentityConfirm';

import '../styles/passkeys.css';

// 패스키 등록·지우기 — 하기 전에 본인 확인을 다시 받는다 (IdentityConfirm.tsx).

interface PasskeyFormProps {
  /** 없으면 등록, 있으면 이 패스키 지우기 */
  target?: PasskeyItem;
  methods: ConfirmMethods;
  onDone: () => void;
  onCancel?: () => void;
}

export function PasskeyForm({ target, methods, onDone, onCancel }: PasskeyFormProps) {
  const { t } = useTranslation();
  const identity = useIdentityConfirm(t, methods);
  const [name, setName] = useState(
    () => suggestDeviceName(navigator.userAgent) || t('passkeys.defaultName'),
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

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
      const who = await identity.confirm();
      if ('leaving' in who) return;
      if ('error' in who) {
        setError(who.error);
        return;
      }
      const failed = await run(who.token);
      if (failed?.code === 'IDENTITY_REQUIRED') {
        // 서버가 다시 켜졌거나 5분이 지남 — 본인 확인 칸을 다시 보여 준다
        identity.forget();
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

  const canSubmit = !busy && identity.ready && (target !== undefined || name.trim().length > 0);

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

      <IdentityFields id="passkey" state={identity} onEdit={() => setError('')} />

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
