import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Alert, Button, FormField, Icon, Input, Modal, Switch } from '@fieldstack/controls';
import {
  needsPrivateHttp,
  ssoOrigins,
  ssoRedirectUris,
  type OidcFormIssue,
} from '@fieldstack/core/browser';

import { copyText } from '../lib/copyText';
import { sameOidcProvider, type AuthPolicy } from '../lib/securityDraft';

// 보안 탭의 "싱글 사인온(OIDC)" 칸 — 켜기·끄기, 공급자 설정, 공급자에 등록할 돌아올 주소 (5부 F5 ③).
// 저장·PIN·잠김 확인은 AdminSecurityPanel이 한다. 시크릿은 적은 값만 보내고, 저장된 값은 서버가 돌려주지 않는다.

/** GET /admin/security의 oidc */
export interface OidcStatus {
  /** unreadable: 저장했지만 암호화 키가 달라 풀지 못함 → 다시 넣어야 함 */
  secret: 'none' | 'ok' | 'unreadable';
  /** 지금 설정으로 로그인에 성공한 적이 있는지 */
  proven: boolean;
  linkedUsers: number;
  selfLinked: boolean;
  /** 저장한 공급자가 내부망 http 주소를 쓰는지 (끝점만 그런 경우까지) */
  usesPrivateHttp: boolean;
  /** 허용된 오리진을 비웠을 때 쓰는 주소 (APP_URL·ALLOWED_ORIGINS) */
  defaultOrigins: string[];
}

interface AdminOidcCardProps {
  draft: AuthPolicy;
  saved: AuthPolicy;
  status: OidcStatus;
  /** 새로 적은 시크릿 */
  secret: string;
  /** 비밀번호 말고 쓸 수 있는 방법이 이미 있는지 (싱글 사인온을 연결했거나 패스키를 등록한 관리자) */
  usable: boolean;
  issues: OidcFormIssue[];
  onToggle: (next: boolean) => void;
  onChange: (patch: Partial<AuthPolicy>) => void;
  onSecret: (value: string) => void;
  onClear: () => void;
}

export function AdminOidcCard(props: AdminOidcCardProps) {
  const { draft, saved, status, secret, usable, issues, onChange, onSecret } = props;
  const { t } = useTranslation();
  const [copied, setCopied] = useState<string | null>(null);
  const [confirmHttp, setConfirmHttp] = useState(false);

  const configured = saved.oidcIssuer !== '' || status.secret !== 'none';
  const open = draft.oidcLogin || configured || draft.oidcIssuer !== '';
  const uris = ssoRedirectUris(
    ssoOrigins(draft.passkeyOrigins.map((o) => o.trim()), status.defaultOrigins),
    window.location.origin,
  );
  // 허용이 꺼져 있는데 내부망 http 공급자면 로그인 화면에 단추가 나오지 않는다 → 이유를 알린다
  const httpBlocked =
    draft.oidcLogin &&
    !draft.oidcAllowPrivateHttp &&
    (needsPrivateHttp(draft.oidcIssuer.trim()) ||
      needsPrivateHttp(draft.oidcDiscoveryUrl.trim()) ||
      (status.usesPrivateHttp && sameOidcProvider(draft, saved)));
  // 저장된 설정이 허용에 막혀 있으면 서버가 확인 여부를 알 수 없다 → 위의 이유만 보이고 아래 안내는 뺀다
  const savedBlocked = status.usesPrivateHttp && !saved.oidcAllowPrivateHttp;
  const errorOf = (field: OidcFormIssue['field']) => {
    const found = issues.find((i) => i.field === field);
    return found && t(`adminSecurity.oidc.issue.${found.issue}`);
  };
  const text = (
    field: 'displayName' | 'issuer' | 'discoveryUrl' | 'clientId',
    key: 'oidcDisplayName' | 'oidcIssuer' | 'oidcDiscoveryUrl' | 'oidcClientId',
    placeholder: string,
  ) => (
    <FormField label={t(`adminSecurity.oidc.${field}`)} htmlFor={`sec-oidc-${field}`}>
      <Input
        id={`sec-oidc-${field}`}
        value={draft[key]}
        onChange={(e) => onChange({ [key]: e.target.value })}
        placeholder={placeholder}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={1000}
        error={errorOf(field)}
        helpText={t(`adminSecurity.oidc.${field}Help`)}
      />
    </FormField>
  );

  return (
    <>
      <p className="admin-panel-sub-title">{t('adminSecurity.oidc.title')}</p>
      <div className="admin-reset-zone admin-security-card">
        <div className="admin-security-row">
          <div className="admin-reset-zone-info">
            <p className="admin-reset-zone-title">{t('adminSecurity.oidc.login')}</p>
            <p className="admin-reset-zone-desc">{t('adminSecurity.oidc.loginDesc')}</p>
          </div>
          <Switch
            id="sec-oidc-login"
            checked={draft.oidcLogin}
            onChange={props.onToggle}
            label={draft.oidcLogin ? t('adminSecurity.on') : t('adminSecurity.off')}
          />
        </div>
        {open && (
          <>
            {text('displayName', 'oidcDisplayName', 'Google')}
            {text('issuer', 'oidcIssuer', 'https://accounts.google.com')}
            {text(
              'discoveryUrl',
              'oidcDiscoveryUrl',
              'https://sso.example.com/.well-known/openid-configuration',
            )}
            <div className="admin-security-row">
              <div className="admin-reset-zone-info">
                <p className="admin-reset-zone-title">{t('adminSecurity.oidc.privateHttp')}</p>
                <p className="admin-reset-zone-desc">{t('adminSecurity.oidc.privateHttpDesc')}</p>
              </div>
              <Switch
                id="sec-oidc-private-http"
                checked={draft.oidcAllowPrivateHttp}
                onChange={(next) =>
                  next ? setConfirmHttp(true) : onChange({ oidcAllowPrivateHttp: false })
                }
                label={
                  draft.oidcAllowPrivateHttp ? t('adminSecurity.on') : t('adminSecurity.off')
                }
              />
            </div>
            {httpBlocked && (
              <Alert variant="warning">{t('adminSecurity.oidc.privateHttpBlocked')}</Alert>
            )}
            {text('clientId', 'oidcClientId', '')}
            <FormField label={t('adminSecurity.oidc.clientSecret')} htmlFor="sec-oidc-clientSecret">
              <Input
                id="sec-oidc-clientSecret"
                type="password"
                value={secret}
                onChange={(e) => onSecret(e.target.value)}
                placeholder={status.secret === 'ok' ? t('adminSecurity.oidc.secretSaved') : ''}
                autoComplete="new-password"
                maxLength={2000}
                error={errorOf('clientSecret')}
                helpText={t(
                  status.secret === 'ok'
                    ? 'adminSecurity.oidc.secretKeep'
                    : 'adminSecurity.oidc.secretHelp',
                )}
              />
            </FormField>
            {status.secret === 'unreadable' && (
              <Alert variant="warning">{t('adminSecurity.oidc.secretUnreadable')}</Alert>
            )}

            <div className="admin-reset-zone-info">
              <p className="admin-reset-zone-title">{t('adminSecurity.oidc.redirectTitle')}</p>
              <p className="admin-reset-zone-desc">{t('adminSecurity.oidc.redirectDesc')}</p>
            </div>
            {uris.map((uri) => (
              <div key={uri} className="admin-security-row">
                <code className="admin-oidc-uri">{uri}</code>
                <Button
                  size="sm"
                  type="button"
                  aria-label={t('adminSecurity.oidc.copyUri', { uri })}
                  onClick={() => void copyText(uri).then(() => setCopied(uri))}
                >
                  {copied === uri ? <><Icon name="check" /> {t('admin.copied')}</> : t('admin.copy')}
                </Button>
              </div>
            ))}

            {saved.oidcLogin && !savedBlocked && (
              <p className="admin-help-text">
                {status.proven
                  ? t('adminSecurity.oidc.proven', { count: status.linkedUsers })
                  : t('adminSecurity.oidc.notProven')}
              </p>
            )}
            {draft.passwordLogin && !usable && !savedBlocked && (
              <p className="admin-help-text">{t('adminSecurity.oidc.needsAdmin')}</p>
            )}
            {configured && (
              <div>
                <Button size="sm" variant="danger" type="button" onClick={props.onClear}>
                  {t('adminSecurity.oidc.clear')}
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      <Modal
        open={confirmHttp}
        onClose={() => setConfirmHttp(false)}
        title={t('adminSecurity.oidc.privateHttp')}
        size="sm"
        footer={
          <>
            <Button type="button" onClick={() => setConfirmHttp(false)}>
              {t('adminSecurity.oidc.privateHttpCancel')}
            </Button>
            <Button
              variant="danger"
              type="button"
              onClick={() => {
                setConfirmHttp(false);
                onChange({ oidcAllowPrivateHttp: true });
              }}
            >
              {t('adminSecurity.oidc.privateHttpConfirm')}
            </Button>
          </>
        }
      >
        <p className="admin-reset-zone-desc" role="alert">
          {t('adminSecurity.oidc.privateHttpWarning')}
        </p>
      </Modal>
    </>
  );
}
