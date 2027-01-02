import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Alert, Button, Card, FormField, Icon, InfoTip, Input } from '@fieldstack/controls';
import {
  needsPrivateHttp,
  ssoOrigins,
  ssoRedirectUris,
  type OidcFormIssue,
} from '@fieldstack/core/browser';

import { copyText } from '../lib/copyText';
import { sameOidcProvider, type AuthPolicy } from '../lib/securityDraft';

// 로그인과 보안의 "싱글 사인온(OIDC)" 카드 — 공급자 설정과, 공급자에 등록할 돌아올 주소 (5부 F5 ③).
// 켜기·끄기는 로그인 방법 카드, 내부망 http 허용과 설정 삭제는 위험 구역 카드, 저장·PIN·잠김 확인은 AdminSecurityPanel이 한다. 시크릿은 적은 값만 보내고, 저장된 값은 서버가 돌려주지 않는다.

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
  /** 켰거나 저장한 설정이 있어 칸을 보일지 */
  open: boolean;
  draft: AuthPolicy;
  saved: AuthPolicy;
  status: OidcStatus;
  /** 새로 적은 시크릿 */
  secret: string;
  issues: OidcFormIssue[];
  onChange: (patch: Partial<AuthPolicy>) => void;
  onSecret: (value: string) => void;
}

export function AdminOidcCard(props: AdminOidcCardProps) {
  const { open, draft, saved, status, secret, issues, onChange, onSecret } = props;
  const { t } = useTranslation();
  const [copied, setCopied] = useState<string | null>(null);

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
    <FormField
      label={t(`adminSecurity.oidc.${field}`)}
      htmlFor={`sec-oidc-${field}`}
      info={t(`adminSecurity.oidc.${field}Help`)}
    >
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
      />
    </FormField>
  );

  return (
    <Card
      icon="link"
      title={t('adminSecurity.oidc.title')}
      description={t('adminSecurity.oidc.desc')}
    >
      {!open ? (
        <p className="admin-help-text">{t('adminSecurity.oidc.closed')}</p>
      ) : (
        <div className="admin-card-fields">
          {text('displayName', 'oidcDisplayName', 'Google')}
          {text('issuer', 'oidcIssuer', 'https://accounts.google.com')}
          {text(
            'discoveryUrl',
            'oidcDiscoveryUrl',
            'https://sso.example.com/.well-known/openid-configuration',
          )}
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

          <div>
            <div className="switch-row-name">
              <p className="switch-row-title">{t('adminSecurity.oidc.redirectTitle')}</p>
              <InfoTip
                about={t('adminSecurity.oidc.redirectTitle')}
                text={t('adminSecurity.oidc.redirectInfo')}
              />
            </div>
            <p className="admin-help-text">{t('adminSecurity.oidc.redirectDesc')}</p>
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
                {copied === uri ? (
                  <>
                    <Icon name="check" /> {t('admin.copied')}
                  </>
                ) : (
                  t('admin.copy')
                )}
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
        </div>
      )}
    </Card>
  );
}
