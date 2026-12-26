import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Alert, Button, Input } from '@fieldstack/controls';

import { apiFetch } from '../lib/apiFetch';
import { formatDate, formatDateTime } from '../lib/displayPrefs';
import {
  originQuery,
  passkeyBlock,
  passkeyBlockText,
  type PasskeyItem,
  type PasskeyOverview,
} from '../lib/passkeys';
import { PasskeyForm, type IdentityGrant } from './PasskeyForm';

import '../styles/passkeys.css';

// 개인 설정의 패스키 — 목록, 추가, 이름 바꾸기, 지우기 (5부 F5 ②).
// 관리자가 패스키 로그인을 켜지 않았고 등록한 것도 없으면 아무것도 보이지 않는다.

type Editing = { kind: 'add' } | { kind: 'rename' | 'delete'; id: string } | null;

export function PasskeySection() {
  const { t } = useTranslation();
  const [overview, setOverview] = useState<PasskeyOverview | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [editing, setEditing] = useState<Editing>(null);
  const [notice, setNotice] = useState('');
  const grant = useRef<IdentityGrant | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch(`/auth/passkey${originQuery()}`);
      const json = (await res.json()) as { success?: boolean; data?: PasskeyOverview };
      setLoadFailed(!json.success);
      if (json.success && json.data) setOverview(json.data);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!overview)
    return loadFailed ? <Alert variant="error">{t('passkeys.errors.load')}</Alert> : null;
  if (!overview.enabled && overview.passkeys.length === 0) return null;

  const block = passkeyBlock(overview.publicOrigin);
  const done = (message: string) => {
    setEditing(null);
    setNotice(message);
    void load();
  };
  const edit = (next: Editing) => {
    setNotice('');
    setEditing(next);
  };

  return (
    <section className="settings-section" aria-labelledby="settings-passkeys">
      <p className="settings-section-label" id="settings-passkeys">
        {t('passkeys.title')}
      </p>
      <p className="passkey-note">{t('passkeys.desc')}</p>
      {!overview.enabled && <Alert variant="info">{t('passkeys.disabledNote')}</Alert>}
      {overview.enabled && block && (
        <Alert variant="warning">{passkeyBlockText(t, block, overview.publicOrigin)}</Alert>
      )}

      {overview.passkeys.length > 0 && (
        <ul className="passkey-list">
          {overview.passkeys.map((item) => (
            <li key={item.id} className="passkey-item">
              {editing?.kind === 'rename' && editing.id === item.id ? (
                <RenameForm
                  item={item}
                  onDone={() => done(t('passkeys.rename.done'))}
                  onCancel={() => edit(null)}
                />
              ) : (
                <div className="passkey-row">
                  <div className="passkey-info">
                    <span className="passkey-name">{item.name}</span>
                    <span className="passkey-meta">
                      {t('passkeys.created', { date: formatDate(item.createdAt) })}
                      {' · '}
                      {item.lastUsedAt
                        ? t('passkeys.lastUsed', { date: formatDateTime(item.lastUsedAt) })
                        : t('passkeys.neverUsed')}
                    </span>
                    <span className="passkey-meta">
                      {t('passkeys.address', { host: item.rpId })}
                      {item.synced && ` · ${t('passkeys.synced')}`}
                    </span>
                  </div>
                  <div className="passkey-actions">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => edit({ kind: 'rename', id: item.id })}
                    >
                      {t('passkeys.rename.button')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      onClick={() => edit({ kind: 'delete', id: item.id })}
                    >
                      {t('passkeys.delete.button')}
                    </Button>
                  </div>
                </div>
              )}
              {editing?.kind === 'delete' && editing.id === item.id && (
                <PasskeyForm
                  target={item}
                  methods={overview.confirmMethods}
                  grant={grant}
                  onDone={() => done(t('passkeys.delete.done'))}
                  onCancel={() => edit(null)}
                />
              )}
            </li>
          ))}
        </ul>
      )}

      {notice && (
        <p className="passkey-done" role="status">
          {notice}
        </p>
      )}
      {editing?.kind === 'add' ? (
        <PasskeyForm
          methods={overview.confirmMethods}
          grant={grant}
          onDone={() => done(t('passkeys.add.done'))}
          onCancel={() => edit(null)}
        />
      ) : (
        overview.enabled &&
        !block && (
          <div>
            <Button type="button" size="sm" onClick={() => edit({ kind: 'add' })}>
              {t('passkeys.add.button')}
            </Button>
          </div>
        )
      )}
    </section>
  );
}

function RenameForm({
  item,
  onDone,
  onCancel,
}: {
  item: PasskeyItem;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(item.name);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setFailed(false);
    try {
      const res = await apiFetch(`/auth/passkey/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim() }),
      });
      if (res.ok) onDone();
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="passkey-form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <Input
        id={`passkey-rename-${item.id}`}
        aria-label={t('passkeys.add.name')}
        value={name}
        maxLength={60}
        autoFocus
        onChange={(e) => setName(e.target.value)}
      />
      {failed && (
        <p className="passkey-error" role="alert">
          {t('passkeys.rename.failed')}
        </p>
      )}
      <div className="passkey-actions">
        <Button type="button" size="sm" onClick={onCancel} disabled={busy}>
          {t('passkeys.cancel')}
        </Button>
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={busy || !name.trim()}
          loading={busy}
        >
          {t('passkeys.rename.submit')}
        </Button>
      </div>
    </form>
  );
}
