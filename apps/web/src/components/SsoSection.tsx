import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Alert, Button } from '@fieldstack/controls';

import { apiFetch } from '../lib/apiFetch';
import { formatDate, formatDateTime } from '../lib/displayPrefs';
import { originQuery, PASSKEYS_CHANGED_EVENT } from '../lib/passkeys';
import { leaveForSso, unlinkSso, type SsoNotice, type SsoOverview } from '../lib/sso';
import { IdentityFields, useIdentityConfirm } from './IdentityConfirm';

import '../styles/passkeys.css';

// 개인 설정의 싱글 사인온 — 내 계정에 공급자 계정을 연결·해제 (5부 F5 ③).
// 관리자가 싱글 사인온을 켜지 않았고 연결한 것도 없으면 아무것도 보이지 않는다.

export function SsoSection({ notice }: { notice: SsoNotice | null }) {
  const { t } = useTranslation();
  const [overview, setOverview] = useState<SsoOverview | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [message, setMessage] = useState<SsoNotice | null>(notice);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch(`/auth/oidc${originQuery()}`);
      const json = (await res.json()) as { success?: boolean; data?: SsoOverview };
      setLoadFailed(!json.success);
      if (json.success && json.data) setOverview(json.data);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 공급자 화면에서 돌아왔으면 결과가 보이게 이 칸으로 내린다 (설정 창에서 맨 아래라)
  const section = useRef<HTMLElement>(null);
  const loaded = overview !== null;
  useEffect(() => {
    if (notice && loaded) section.current?.scrollIntoView({ block: 'nearest' });
  }, [notice, loaded]);

  const noticeLine = message && (
    <p className={message.ok ? 'passkey-done' : 'passkey-error'} role={message.ok ? 'status' : 'alert'}>
      {message.text}
    </p>
  );
  if (!overview) return loadFailed ? <Alert variant="error">{t('sso.errors.load')}</Alert> : noticeLine;
  const { linked } = overview;
  if (!overview.enabled && !linked) return noticeLine;

  const edit = (next: boolean) => {
    setMessage(null);
    setEditing(next);
  };

  return (
    <section ref={section} className="settings-section" aria-labelledby="settings-sso">
      <p className="settings-section-label" id="settings-sso">
        {t('sso.title')}
      </p>
      <p className="passkey-note">{t('sso.desc', { name: overview.displayName })}</p>
      {!overview.enabled && <Alert variant="info">{t('sso.disabledNote')}</Alert>}
      {overview.issue && <Alert variant="warning">{t('sso.block.otherAddress')}</Alert>}

      {linked && (
        <div className="passkey-item">
          <div className="passkey-row">
            <div className="passkey-info">
              <span className="passkey-name">{linked.email ?? overview.displayName}</span>
              <span className="passkey-meta">
                {t('sso.linkedAt', { date: formatDate(linked.createdAt) })}
                {linked.lastUsedAt &&
                  ` · ${t('passkeys.lastUsed', { date: formatDateTime(linked.lastUsedAt) })}`}
              </span>
            </div>
            {!editing && (
              <Button type="button" size="sm" variant="danger" onClick={() => edit(true)}>
                {t('sso.unlink')}
              </Button>
            )}
          </div>
        </div>
      )}
      {noticeLine}
      {!linked && !editing && !overview.issue && (
        <div>
          <Button type="button" size="sm" onClick={() => edit(true)}>
            {t('sso.link', { name: overview.displayName })}
          </Button>
        </div>
      )}
      {editing && (
        <SsoLinkForm
          overview={overview}
          onUnlinked={() => {
            setEditing(false);
            setMessage({ ok: true, text: t('sso.unlinked') });
            void load();
          }}
          onCancel={() => edit(false)}
        />
      )}
    </section>
  );
}

/** 연결돼 있으면 해제, 아니면 연결 (공급자 화면으로 옮겨 감) */
function SsoLinkForm({
  overview,
  onUnlinked,
  onCancel,
}: {
  overview: SsoOverview;
  onUnlinked: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const identity = useIdentityConfirm(t, overview.confirmMethods);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const unlinking = overview.linked !== null;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const who = await identity.confirm();
    if ('leaving' in who) return;
    if ('error' in who) {
      setBusy(false);
      setError(who.error);
      return;
    }
    const done = unlinking
      ? await unlinkSso(t, apiFetch, who.token)
      : await leaveForSso(t, apiFetch, '/auth/oidc/link/start', {
          identity: who.token,
          returnTo: window.location.hash,
        });
    if (done.ok && !unlinking) return; // 공급자 화면으로 옮겨 가는 중
    setBusy(false);
    if (!done.ok) {
      if (done.code === 'IDENTITY_REQUIRED') identity.forget();
      setError(done.error);
      return;
    }
    window.dispatchEvent(new Event(PASSKEYS_CHANGED_EVENT));
    onUnlinked();
  };

  return (
    <form className="passkey-form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <p className="passkey-note">
        {t(unlinking ? 'sso.unlinkDesc' : 'sso.linkDesc', { name: overview.displayName })}
      </p>
      <IdentityFields id="sso" state={identity} onEdit={() => setError('')} />
      {error && (
        <p className="passkey-error" role="alert">
          {error}
        </p>
      )}
      <div className="passkey-actions">
        <Button type="button" size="sm" onClick={onCancel} disabled={busy}>
          {t('passkeys.cancel')}
        </Button>
        <Button
          type="submit"
          size="sm"
          variant={unlinking ? 'danger' : 'primary'}
          disabled={busy || !identity.ready}
          loading={busy}
        >
          {unlinking ? t('sso.unlink') : t('sso.linkSubmit')}
        </Button>
      </div>
    </form>
  );
}
