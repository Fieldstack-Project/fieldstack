import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button, FormField, Icon, InfoTip, Input, Modal, RadioGroup, Select } from '@fieldstack/controls';

import { apiFetch } from '../lib/apiFetch';
import { copyText } from '../lib/copyText';
import { formatDate } from '../lib/displayPrefs';
import { inviteUrl, timeLeft, type InviteLink } from '../lib/inviteLinks';

// 관리자 → 사용자 화면의 아래쪽, 초대 링크: 만들기(기간·횟수·메모·이메일), 사용 수·남은 기간 보기, 취소.
// 일반 사용자만 만드는 초대라 관리자 PIN을 묻지 않는다. 링크 원문은 만든 직후 한 번만 보인다.

const DAY_OPTIONS = [1, 3, 7, 14, 30, 90];
const MAX_USES = 100;

const STATUS_PILL: Record<InviteLink['status'], string> = {
  active: 'admin-table-pill-ok',
  used_up: '',
  expired: 'admin-table-pill-warn',
  revoked: 'admin-table-pill-err',
};

interface ApiReply<T> {
  success: boolean;
  code?: string;
  data?: T;
}

/** show: 이 부분이 보이게 화면을 내린다 */
export function AdminInvitesPanel({ show }: { show: boolean }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLElement>(null);
  const [invites, setInvites] = useState<InviteLink[] | null>(null);
  const [error, setError] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [madeUrl, setMadeUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [target, setTarget] = useState<InviteLink | null>(null);
  const [revoking, setRevoking] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch('/admin/invite-links');
      const json = (await res.json()) as ApiReply<{ invites: InviteLink[] }>;
      if (!res.ok || !json.data) {
        setError(t('admin.inviteLinks.loadFailed'));
        return;
      }
      setInvites(json.data.invites);
      setError('');
    } catch {
      setError(t('admin.err.server'));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  // 목록까지 나온 뒤 한 번 — 그 전에는 아래가 짧아 끝까지 내려가지 않는다
  const loaded = invites !== null || error !== '';
  useEffect(() => {
    if (show && loaded) ref.current?.scrollIntoView({ block: 'start' });
  }, [show, loaded]);

  const revoke = async (e: FormEvent) => {
    e.preventDefault();
    if (!target || revoking) return;
    setRevoking(true);
    try {
      const res = await apiFetch(`/admin/invite-links/${target.id}`, { method: 'DELETE' });
      if (res.ok) void load();
      else setError(t('admin.err.changeFailed'));
    } catch {
      setError(t('admin.err.server'));
    } finally {
      setRevoking(false);
      setTarget(null);
    }
  };

  const copy = async () => {
    if (!madeUrl) return;
    await copyText(madeUrl);
    setCopied(true);
  };

  const leftText = (invite: InviteLink) => {
    const { unit, n } = timeLeft(invite.expiresAt, Date.now());
    return t(`admin.inviteLinks.left.${unit}`, { n });
  };

  return (
    <section ref={ref} className="admin-part" aria-labelledby="admin-invites-title">
      <div className="admin-part-head">
        <div>
          <div className="admin-part-name">
            <h2 id="admin-invites-title">{t('admin.sections.invites')}</h2>
            <InfoTip about={t('admin.sections.invites')} text={t('admin.inviteLinks.info')} />
          </div>
          <p className="admin-help-text">{t('admin.inviteLinks.help')}</p>
        </div>
        <Button size="sm" type="button" onClick={() => setCreateOpen(true)}>
          <Icon name="plus" /> {t('admin.inviteLinks.make')}
        </Button>
      </div>
      {error && (
        <p className="admin-pin-error" role="alert">
          {error}
        </p>
      )}
      {!error && invites === null && <p className="admin-help-text">{t('admin.loadingList')}</p>}
      {invites?.length === 0 && (
        <div className="admin-panel-placeholder">
          <Icon name="link" size="xl" className="admin-panel-placeholder-icon" />
          <p className="admin-panel-placeholder-title">{t('admin.inviteLinks.empty')}</p>
          <p className="admin-panel-placeholder-desc">{t('admin.inviteLinks.emptyDesc')}</p>
        </div>
      )}
      {invites && invites.length > 0 && (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>{t('admin.inviteLinks.colNote')}</th>
                <th>{t('admin.inviteLinks.colUses')}</th>
                <th>{t('admin.inviteLinks.colLeft')}</th>
                <th>{t('admin.users.colStatus')}</th>
                <th>{t('admin.inviteLinks.colMade')}</th>
                <th aria-label={t('admin.colActions')}></th>
              </tr>
            </thead>
            <tbody>
              {invites.map((invite) => (
                <tr key={invite.id}>
                  <td>
                    {invite.note ?? <span className="admin-table-time">—</span>}
                    {invite.email && <p className="admin-table-sub">{invite.email}</p>}
                  </td>
                  <td className="admin-table-nowrap">
                    {t('admin.inviteLinks.uses', { used: invite.usedCount, max: invite.maxUses })}
                  </td>
                  <td className="admin-table-time">
                    {invite.status === 'active' ? leftText(invite) : '—'}
                  </td>
                  <td>
                    <span className={`admin-table-pill ${STATUS_PILL[invite.status]}`}>
                      {t(`admin.inviteLinks.status.${invite.status}`)}
                    </span>
                  </td>
                  <td className="admin-table-time" title={invite.createdBy ?? undefined}>
                    {formatDate(invite.createdAt)}
                  </td>
                  <td>
                    <div className="admin-table-actions">
                      {invite.status === 'active' && (
                        <Button
                          size="sm"
                          variant="danger"
                          type="button"
                          onClick={() => setTarget(invite)}
                        >
                          {t('admin.inviteLinks.revoke')}
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title={t('admin.inviteLinks.make')}
        size="sm"
      >
        {createOpen && (
          <CreateInviteForm
            onCancel={() => setCreateOpen(false)}
            onMade={(url) => {
              setCreateOpen(false);
              setCopied(false);
              setMadeUrl(url);
              void load();
            }}
          />
        )}
      </Modal>

      <Modal
        open={madeUrl !== null}
        onClose={() => setMadeUrl(null)}
        title={t('admin.inviteLinks.madeTitle')}
        size="md"
      >
        <div className="admin-invite-form">
          <p className="admin-help-text">{t('admin.inviteLinks.madeDesc')}</p>
          <div className="admin-invite-token-box">
            <code className="admin-invite-token">{madeUrl}</code>
            <Button size="sm" type="button" onClick={() => void copy()}>
              {copied ? <><Icon name="check" /> {t('admin.copied')}</> : t('admin.copy')}
            </Button>
          </div>
          <p className="admin-help-text">{t('admin.inviteLinks.madeOnce')}</p>
          <div className="admin-modal-actions">
            <Button size="sm" variant="primary" type="button" onClick={() => setMadeUrl(null)}>
              {t('admin.close')}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={target !== null}
        onClose={() => setTarget(null)}
        title={t('admin.inviteLinks.revokeTitle')}
        size="sm"
      >
        <form className="admin-invite-form" onSubmit={(e) => void revoke(e)} noValidate>
          <p className="admin-help-text">{t('admin.inviteLinks.revokeDesc')}</p>
          <div className="admin-modal-actions">
            <Button size="sm" type="button" onClick={() => setTarget(null)}>
              {t('admin.close')}
            </Button>
            <Button size="sm" variant="danger" type="submit" loading={revoking} disabled={revoking}>
              {t('admin.inviteLinks.revoke')}
            </Button>
          </div>
        </form>
      </Modal>
    </section>
  );
}

function CreateInviteForm({
  onCancel,
  onMade,
}: {
  onCancel: () => void;
  onMade: (url: string) => void;
}) {
  const { t } = useTranslation();
  const [days, setDays] = useState('7');
  const [many, setMany] = useState(false);
  const [uses, setUses] = useState('5');
  const [note, setNote] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // 이메일을 정하면 계정이 하나만 나오므로 한 번만 쓸 수 있다
  const fixed = email.trim().length > 0;
  const maxUses = fixed || !many ? 1 : Number(uses);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (fixed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError(t('admin.err.invalidEmail'));
      return;
    }
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_USES) {
      setError(t('admin.inviteLinks.badUses', { max: MAX_USES }));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await apiFetch('/admin/invite-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresInDays: Number(days), maxUses, note, email: email.trim() }),
      });
      const json = (await res.json()) as ApiReply<{ token: string; url: string | null }>;
      if (res.ok && json.data) onMade(inviteUrl(json.data, window.location.origin));
      else
        setError(
          json.code === 'EMAIL_TAKEN'
            ? t('admin.inviteLinks.emailTaken')
            : t('admin.inviteLinks.makeFailed'),
        );
    } catch {
      setError(t('admin.err.server'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="admin-invite-form" onSubmit={(e) => void submit(e)} noValidate>
      <FormField label={t('admin.inviteLinks.days')} htmlFor="invite-days">
        <Select
          id="invite-days"
          value={days}
          options={DAY_OPTIONS.map((n) => ({
            value: String(n),
            label: t('admin.inviteLinks.dayOption', { n }),
          }))}
          onChange={(e) => setDays(e.target.value)}
        />
      </FormField>
      <RadioGroup
        name="invite-uses"
        label={t('admin.inviteLinks.usesLabel')}
        options={[
          { value: 'once', label: t('admin.inviteLinks.once') },
          { value: 'many', label: t('admin.inviteLinks.many'), disabled: fixed },
        ]}
        value={many && !fixed ? 'many' : 'once'}
        onChange={(value) => setMany(value === 'many')}
      />
      {many && !fixed && (
        <FormField label={t('admin.inviteLinks.count', { max: MAX_USES })} htmlFor="invite-count">
          <Input
            id="invite-count"
            type="number"
            min={2}
            max={MAX_USES}
            value={uses}
            onChange={(e) => setUses(e.target.value)}
          />
        </FormField>
      )}
      <FormField
        label={t('admin.inviteLinks.note')}
        htmlFor="invite-note"
        helpText={t('admin.inviteLinks.noteHint')}
      >
        <Input
          id="invite-note"
          value={note}
          maxLength={200}
          autoComplete="off"
          onChange={(e) => setNote(e.target.value)}
        />
      </FormField>
      <FormField
        label={t('admin.inviteLinks.email')}
        htmlFor="invite-email"
        helpText={t('admin.inviteLinks.emailHint')}
      >
        <Input
          id="invite-email"
          type="email"
          value={email}
          autoComplete="off"
          placeholder="user@example.com"
          onChange={(e) => {
            setEmail(e.target.value);
            setError('');
          }}
        />
      </FormField>
      {error && (
        <p className="admin-pin-error" role="alert">
          {error}
        </p>
      )}
      <div className="admin-modal-actions">
        <Button size="sm" type="button" onClick={onCancel}>
          {t('admin.cancel')}
        </Button>
        <Button size="sm" variant="primary" type="submit" loading={busy} disabled={busy}>
          {t('admin.inviteLinks.submit')}
        </Button>
      </div>
    </form>
  );
}
