import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@fieldstack/controls';

import { leaveForSso, type SsoInfo } from '../lib/sso';

interface SsoButtonProps {
  info: SsoInfo;
  /** /auth/oidc/start에 보낼 값 (로그인 상태 유지·초대 토큰) */
  body: { remember?: boolean; inviteToken?: string };
  /** 돌아온 뒤 열 화면 (해시) */
  returnTo: string;
  /** "로그인" 대신 "가입하기" */
  signup?: boolean;
  primary?: boolean;
}

/** "<표시 이름>(으)로 로그인" — 공급자 화면으로 옮겨 간다 */
export function SsoButton({ info, body, returnTo, signup = false, primary = false }: SsoButtonProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // 공급자 화면에서 "뒤로"로 돌아오면 브라우저가 누른 채의 화면을 되살린다
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) setBusy(false);
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  if (info.issue) return <p className="login-passkey-hint">{t('sso.block.otherAddress')}</p>;

  const go = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    const left = await leaveForSso(t, fetch, '/auth/oidc/start', { body, returnTo });
    if (left.ok) return;
    setBusy(false);
    setError(left.error);
  };

  return (
    <>
      <Button
        variant={primary ? 'primary' : undefined}
        block
        type="button"
        loading={busy}
        disabled={busy}
        onClick={() => void go()}
      >
        {t(signup ? 'sso.signUpWith' : 'sso.signInWith', { name: info.displayName })}
      </Button>
      {error && (
        <p className="login-inline-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
