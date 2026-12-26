import { useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { Alert, FormField, Input, RadioGroup } from '@fieldstack/controls';

import { apiFetch } from '../lib/apiFetch';
import { identityToken, setIdentityGrant, type IdentityGrant } from '../lib/identityGrant';
import { assertPasskey, postPasskey, type ConfirmMethods } from '../lib/passkeys';
import { leaveForSso } from '../lib/sso';

import '../styles/passkeys.css';

// 본인 확인 — 패스키 등록·지우기와 싱글 사인온 연결·해제 전에 다시 받는다 (서버가 5분짜리 증표를 줌).
// 비밀번호·인증 앱 코드·패스키는 이 화면에서 끝나고, 싱글 사인온은 공급자 화면에 갔다 온다 (돌아오면 증표가 생겨 있음).

type ConfirmMethod = keyof ConfirmMethods;

/** 증표가 있으면 그것, 화면을 떠나는 중이면 leaving, 아니면 이유 */
type Confirmed = { token: string } | { leaving: true } | { error: string };

export interface IdentityState {
  confirmed: boolean;
  method: ConfirmMethod | null;
  available: ConfirmMethod[];
  secret: string;
  /** 지금 제출할 수 있는지 (칸을 다 채웠는지) */
  ready: boolean;
  choose: (method: ConfirmMethod) => void;
  setSecret: (value: string) => void;
  /** 고른 방법으로 증표를 받는다 (이미 있으면 그대로) */
  confirm: () => Promise<Confirmed>;
  /** 서버가 증표를 받지 않음 — 다시 묻는다 */
  forget: () => void;
}

export function useIdentityConfirm(t: TFunction, methods: ConfirmMethods): IdentityState {
  const available = (['totp', 'password', 'passkey', 'oidc'] as const).filter((m) => methods[m]);
  const [method, setMethod] = useState<ConfirmMethod | null>(available[0] ?? null);
  const [secret, setSecret] = useState('');
  const [confirmed, setConfirmed] = useState(() => identityToken() !== null);

  const confirm = async (): Promise<Confirmed> => {
    const have = identityToken();
    if (have) return { token: have };
    if (!method) return { error: t('passkeys.confirm.noMethod') };
    if (method === 'oidc') {
      const left = await leaveForSso(t, apiFetch, '/auth/oidc/confirm/start', {
        returnTo: window.location.hash,
      });
      return left.ok ? { leaving: true } : { error: left.error };
    }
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
    if (!result.ok) return { error: result.error };
    setIdentityGrant(result.value);
    setConfirmed(true);
    return { token: result.value.token };
  };

  return {
    confirmed,
    method,
    available,
    secret,
    ready:
      confirmed ||
      (method === 'totp'
        ? /^\d{6}$/.test(secret)
        : method === 'password'
          ? secret.length > 0
          : method !== null),
    choose: (next) => {
      setMethod(next);
      setSecret('');
    },
    setSecret,
    confirm,
    forget: () => {
      setIdentityGrant(null);
      setConfirmed(false);
    },
  };
}

/** 본인 확인 칸. 이미 확인했으면 아무것도 그리지 않는다 */
export function IdentityFields({
  id,
  state,
  onEdit,
}: {
  /** 칸 이름이 겹치지 않게 붙이는 앞 글자 */
  id: string;
  state: IdentityState;
  onEdit: () => void;
}) {
  const { t } = useTranslation();
  const { confirmed, method, available, secret } = state;
  if (confirmed) return null;
  const needsSecret = method === 'password' || method === 'totp';

  return (
    <>
      {available.length === 0 && <Alert variant="warning">{t('passkeys.confirm.noMethod')}</Alert>}
      {available.length > 1 && (
        <RadioGroup
          name={`${id}-confirm-method`}
          options={available.map((value) => ({ value, label: t(`passkeys.confirm.${value}`) }))}
          value={method ?? ''}
          onChange={(value) => {
            state.choose(value as ConfirmMethod);
            onEdit();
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
          htmlFor={`${id}-confirm`}
          helpText={t('passkeys.confirm.why')}
        >
          <Input
            id={`${id}-confirm`}
            type={method === 'password' ? 'password' : 'text'}
            inputMode={method === 'totp' ? 'numeric' : undefined}
            maxLength={method === 'totp' ? 6 : undefined}
            autoComplete={method === 'password' ? 'current-password' : 'one-time-code'}
            value={secret}
            onChange={(e) => {
              state.setSecret(e.target.value);
              onEdit();
            }}
          />
        </FormField>
      )}
      {method === 'passkey' && <p className="passkey-note">{t('passkeys.confirm.passkeyHint')}</p>}
      {method === 'oidc' && <p className="passkey-note">{t('passkeys.confirm.oidcHint')}</p>}
    </>
  );
}
