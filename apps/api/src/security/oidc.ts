import crypto from 'node:crypto';

import type { DbProvider, SystemSettingsService } from '@fieldstack/core' with {
  'resolution-mode': 'import',
};
import type { ClientAuth, Configuration } from 'openid-client' with { 'resolution-mode': 'import' };

import type { SecretBox } from '../integrations/secret-box';
import { log } from '../middleware/logger';
import type { AuthPolicy } from './auth-policy';
import { assertAllowed, findAddressError, oidcFetch } from './oidc-fetch';

// ── 싱글 사인온 공급자·연결 (OIDC, 5부 F5 ③, 결정 #28) ─────────────────────
//
// 프로토콜(Discovery·PKCE·state·nonce·id_token 확인)은 openid-client가 한다. 여기서는 공급자 설정, 클라이언트 만들기,
// 공급자 계정과 이 앱 계정의 연결(표 oidc_identities)을 맡는다. 로그인 한 번의 흐름은 oidc-flow.ts, API는 routes/oidc.ts.
//
//   - 공급자는 하나. 키(클라이언트 ID·시크릿)는 관리자가 자기 공급자에서 발급해 넣는다 (결정 #26과 같음).
//   - 시크릿은 SecretBox 암호문으로만 저장하고 어떤 API도 돌려주지 않는다.
//   - 발급자·모든 끝점은 https. http는 이 컴퓨터(localhost·127.0.0.1)와, 관리자가 "내부망 http 공급자 허용"을 켰을 때의
//     내부망 주소만 받는다 (oidc-fetch.ts). 허용을 끄면 그런 공급자는 설정이 없는 것으로 본다 (단추 숨김·잠김 방지에서 안 셈).
//   - 사람은 (issuer, sub)로만 찾는다. 이메일은 처음 연결할 때만 본다.
//   - "확인된 설정": 지금 설정으로 공급자에서 토큰을 실제로 받아 본 적이 있는지 지문으로 적어 둔다.
//     설정을 바꾸면 지문이 달라져, 한 번 성공하기 전에는 잠김 방지가 싱글 사인온을 쓸 수 있는 방법으로 세지 않는다.

const SECRET_KEY = 'auth.oidc_client_secret';
const PROVEN_KEY = 'auth.oidc_proven';
/** 저장한 공급자가 내부망 http를 쓰면 그 설정의 지문 (발급자는 https인데 끝점만 http인 경우도 알 수 있게) */
const PRIVATE_HTTP_KEY = 'auth.oidc_private_http';
const HTTP_TIMEOUT_SECONDS = 10;
/** Discovery 결과를 다시 쓰는 시간 (공급자가 끝점을 바꾸면 이 안에 따라감) */
const CLIENT_CACHE_MS = 60 * 60_000;
const WELL_KNOWN = '/.well-known/';

export interface OidcIdentity {
  id: string;
  userId: string;
  email: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

/** 공급자가 확인해 준 사람 */
export interface OidcClaims {
  issuer: string;
  subject: string;
  /** 소문자 */
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

// ── 공급자 ────────────────────────────────────────────────────

interface Provider {
  issuer: string;
  discoveryUrl: string;
  clientId: string;
  clientSecret: string;
  allowPrivateHttp: boolean;
}

/** insecure_endpoint: 끝점이 허용되지 않은 http · public_address: 내부 이름이 공인 IP로 풀림 */
export type DiscoveryFailure =
  | 'unreachable'
  | 'not_found'
  | 'not_oidc'
  | 'issuer_mismatch'
  | 'insecure_endpoint'
  | 'public_address';
export type ProviderCheck =
  | { ok: true; issuer: string; privateHttp: boolean }
  /** found: 공급자가 알려 준 발급자(issuer_mismatch)나 막힌 주소(insecure_endpoint·public_address) */
  | { ok: false; reason: DiscoveryFailure; found?: string };

class DiscoveryError extends Error {
  public constructor(
    public readonly reason: DiscoveryFailure,
    public readonly found?: string,
  ) {
    super(`OIDC discovery failed: ${reason}`);
    this.name = 'DiscoveryError';
  }
}

/** openid-client 오류를 로그에 남길 짧은 말로 (응답 본문·토큰은 넣지 않는다) */
export function oidcErrorSummary(err: unknown): Record<string, unknown> {
  const e = err as { code?: unknown; error?: unknown; message?: unknown; cause?: { cause?: { claim?: unknown } } };
  const claim = e.cause?.cause?.claim;
  return {
    code: typeof e.code === 'string' ? e.code : undefined,
    error: typeof e.error === 'string' ? e.error.slice(0, 100) : undefined,
    claim: typeof claim === 'string' ? claim : undefined,
    message: String(e.message ?? '').slice(0, 200),
  };
}

function refused(err: unknown): DiscoveryError | null {
  const found = findAddressError(err);
  return found && new DiscoveryError(found.refusal === 'insecure' ? 'insecure_endpoint' : found.refusal, found.address);
}

/** privateHttp: 발급자·Discovery·끝점 가운데 내부망 http가 있는지 */
async function discover(p: Provider): Promise<{ config: Configuration; privateHttp: boolean }> {
  const client = await import('openid-client');
  const { needsPrivateHttp, sameIssuer } = await import('@fieldstack/core');
  const url = p.discoveryUrl || `${p.issuer.replace(/\/+$/, '')}${WELL_KNOWN}openid-configuration`;
  // 시크릿은 본문(post)으로 보낸다. Basic은 "-"·"." 같은 글자를 %로 바꿔 넣는데 그것을 풀지 않는 공급자가 있어서다.
  // 공급자가 post를 받는다고 알리지 않으면 표준 기본값인 Basic으로 보낸다
  const auth: ClientAuth = (as, c, body, headers) => {
    const post = as.token_endpoint_auth_methods_supported?.includes('client_secret_post');
    const send = post ? client.ClientSecretPost(p.clientSecret) : client.ClientSecretBasic(p.clientSecret);
    send(as, c, body, headers);
  };
  let config: Configuration;
  try {
    config = await client.discovery(new URL(url), p.clientId, undefined, auth, {
      timeout: HTTP_TIMEOUT_SECONDS,
      execute: [
        // 토큰 끝점에서 바로 받은 id_token도 공개키로 서명을 확인한다 (기본은 TLS만 믿고 건너뜀)
        client.enableNonRepudiationChecks,
        // 라이브러리의 "https만"은 켜고 끄기뿐이라 풀고, 어느 http를 받을지는 oidcFetch·assertAllowed가 요청마다 정한다
        client.allowInsecureRequests,
      ],
      [client.customFetch]: oidcFetch(p.allowPrivateHttp),
    });
  } catch (err) {
    log.warn('auth', 'OIDC discovery failed', oidcErrorSummary(err));
    const address = refused(err);
    if (address) throw address;
    const code = (err as { code?: string }).code;
    if (code === 'OAUTH_RESPONSE_IS_NOT_CONFORM') throw new DiscoveryError('not_found');
    const malformed = ['OAUTH_RESPONSE_IS_NOT_JSON', 'OAUTH_PARSE_ERROR', 'OAUTH_INVALID_RESPONSE'];
    throw new DiscoveryError(code && malformed.includes(code) ? 'not_oidc' : 'unreachable');
  }
  const meta = config.serverMetadata();
  // Discovery 주소로 받은 값이라 라이브러리가 발급자를 비교하지 않는다 → 관리자가 적은 발급자와 직접 비교
  if (!sameIssuer(meta.issuer, p.issuer)) throw new DiscoveryError('issuer_mismatch', meta.issuer);
  if (!meta.authorization_endpoint || !meta.token_endpoint || !meta.jwks_uri) throw new DiscoveryError('not_oidc');
  const endpoints = [meta.authorization_endpoint, meta.token_endpoint, meta.jwks_uri];
  if (meta.userinfo_endpoint) endpoints.push(meta.userinfo_endpoint);
  for (const endpoint of endpoints) {
    if (!URL.canParse(endpoint)) throw new DiscoveryError('not_oidc');
    try {
      await assertAllowed(endpoint, p.allowPrivateHttp);
    } catch (err) {
      log.warn('auth', 'OIDC endpoint refused', oidcErrorSummary(err));
      throw refused(err) ?? new DiscoveryError('unreachable');
    }
  }
  return { config, privateHttp: [p.issuer, url, ...endpoints].some(needsPrivateHttp) };
}

type IdentityRow = {
  id: string;
  user_id: string;
  email: string | null;
  created_at: string;
  last_used_at: string | null;
};
const COLUMNS = 'id, user_id, email, created_at, last_used_at';

function toIdentity(row: IdentityRow): OidcIdentity {
  return {
    id: row.id,
    userId: row.user_id,
    email: row.email,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

export type SecretState = 'none' | 'ok' | 'unreadable';

export interface OidcServiceOptions {
  /** APP_URL·ALLOWED_ORIGINS (보안 탭의 "허용된 오리진"이 비었을 때 돌아올 주소로 씀) */
  serverUrls: string[];
  now?: () => number;
}

export class OidcService {
  private cached: { key: string; config: Configuration; at: number } | null = null;

  public constructor(
    private readonly db: DbProvider,
    private readonly settings: SystemSettingsService,
    private readonly secretBox: SecretBox,
    private readonly opts: OidcServiceOptions,
  ) {}

  private get now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  // ── 설정 ───────────────────────────────────────────────────

  private async secretCipher(): Promise<string> {
    return (await this.settings.get(SECRET_KEY)) ?? '';
  }

  /** 저장한 공급자가 내부망 http를 쓰는지 (허용이 켜져 있는지와 상관없이) */
  public async usesPrivateHttp(policy: AuthPolicy): Promise<boolean> {
    const { needsPrivateHttp } = await import('@fieldstack/core');
    if (needsPrivateHttp(policy.oidcIssuer) || needsPrivateHttp(policy.oidcDiscoveryUrl)) return true;
    const saved = await this.settings.get(PRIVATE_HTTP_KEY);
    return !!saved && saved === (await this.fingerprint(policy));
  }

  /** 저장한 설정(시크릿까지)으로 discovery에 성공한 뒤에 적는다 */
  public async rememberPrivateHttp(policy: AuthPolicy, uses: boolean): Promise<void> {
    const value = uses ? await this.fingerprint(policy) : '';
    if (((await this.settings.get(PRIVATE_HTTP_KEY)) ?? '') !== value) await this.settings.set(PRIVATE_HTTP_KEY, value);
  }

  /** 쓸 수 있는 공급자 설정. 모자라거나, 내부망 http 공급자인데 허용이 꺼져 있으면 null */
  private async provider(policy: AuthPolicy): Promise<Provider | null> {
    const cipher = await this.secretCipher();
    const clientSecret = cipher ? this.secretBox.decrypt(cipher) : null;
    if (!clientSecret || !policy.oidcIssuer || !policy.oidcClientId) return null;
    if (!policy.oidcAllowPrivateHttp && (await this.usesPrivateHttp(policy))) return null;
    return {
      issuer: policy.oidcIssuer,
      discoveryUrl: policy.oidcDiscoveryUrl,
      clientId: policy.oidcClientId,
      clientSecret,
      allowPrivateHttp: policy.oidcAllowPrivateHttp,
    };
  }

  /** unreadable: 저장했지만 암호화 키가 달라 풀지 못함 (백업을 다른 키의 서버에 복원한 경우 등) */
  public async secretState(): Promise<SecretState> {
    const cipher = await this.secretCipher();
    if (!cipher) return 'none';
    return this.secretBox.decrypt(cipher) === null ? 'unreadable' : 'ok';
  }

  /** 적은 값이 저장한 시크릿과 다른지 */
  public async secretDiffers(secret: string): Promise<boolean> {
    const cipher = await this.secretCipher();
    return !cipher || this.secretBox.decrypt(cipher) !== secret;
  }

  /** null이면 지운다 */
  public async saveSecret(secret: string | null): Promise<void> {
    await this.settings.set(SECRET_KEY, secret === null ? '' : this.secretBox.encrypt(secret));
  }

  /** 켜져 있고 공급자 설정이 갖춰졌는지 (로그인 단추를 보일지) */
  public async ready(policy: AuthPolicy): Promise<boolean> {
    return policy.oidcLogin && (await this.provider(policy)) !== null;
  }

  private async fingerprint(policy: AuthPolicy): Promise<string> {
    const parts = [policy.oidcIssuer, policy.oidcDiscoveryUrl, policy.oidcClientId, await this.secretCipher()];
    return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  }

  /** 지금 설정으로 공급자에서 토큰을 받아 본 적이 있는지 */
  public async proven(policy: AuthPolicy): Promise<boolean> {
    if ((await this.provider(policy)) === null) return false;
    return (await this.settings.get(PROVEN_KEY)) === (await this.fingerprint(policy));
  }

  public async markProven(policy: AuthPolicy): Promise<void> {
    if (!(await this.proven(policy))) await this.settings.set(PROVEN_KEY, await this.fingerprint(policy));
  }

  /** 저장하기 전에 공급자에 물어본다. 성공하면 공급자가 쓰는 발급자 이름을 돌려준다 (id_token과 글자까지 같아야 하므로) */
  public async checkProvider(policy: AuthPolicy, newSecret: string | null): Promise<ProviderCheck> {
    const clientSecret = newSecret ?? this.secretBox.decrypt(await this.secretCipher()) ?? '';
    try {
      const { config, privateHttp } = await discover({
        issuer: policy.oidcIssuer,
        discoveryUrl: policy.oidcDiscoveryUrl,
        clientId: policy.oidcClientId,
        clientSecret,
        allowPrivateHttp: policy.oidcAllowPrivateHttp,
      });
      return { ok: true, issuer: config.serverMetadata().issuer, privateHttp };
    } catch (err) {
      if (!(err instanceof DiscoveryError)) throw err;
      return { ok: false, reason: err.reason, ...(err.found ? { found: err.found } : {}) };
    }
  }

  /** 공급자와 말할 클라이언트. 설정이 갖춰지지 않았으면 null, 공급자에 닿지 않으면 던진다 */
  public async client(policy: AuthPolicy): Promise<Configuration | null> {
    const provider = await this.provider(policy);
    if (!provider) return null;
    // 허용을 바꾸면 요청 규칙도 달라지므로 다시 만든다
    const key = `${await this.fingerprint(policy)}:${String(provider.allowPrivateHttp)}`;
    if (this.cached?.key === key && this.now - this.cached.at < CLIENT_CACHE_MS) return this.cached.config;
    const { config, privateHttp } = await discover(provider);
    await this.rememberPrivateHttp(policy, privateHttp);
    this.cached = { key, config, at: this.now };
    return config;
  }

  // ── 주소 ───────────────────────────────────────────────────

  public get serverUrls(): string[] {
    return this.opts.serverUrls;
  }

  public async address(policy: AuthPolicy, origin: string) {
    const { checkSsoAddress, ssoOrigins } = await import('@fieldstack/core');
    return checkSsoAddress(origin, ssoOrigins(policy.passkeyOrigins, this.opts.serverUrls));
  }

  /** 로그인·가입 화면이 단추를 그릴 때 쓰는 값. 꺼져 있거나 설정이 모자라면 null */
  public async loginInfo(policy: AuthPolicy, origin: string) {
    if (!(await this.ready(policy))) return null;
    const address = await this.address(policy, origin);
    return { displayName: policy.oidcDisplayName, issue: address.ok ? null : address.issue };
  }

  // ── 연결 ───────────────────────────────────────────────────

  public async findBySubject(issuer: string, subject: string): Promise<OidcIdentity | null> {
    const [row] = await this.db.query<IdentityRow>(
      `SELECT ${COLUMNS} FROM oidc_identities WHERE issuer = $1 AND subject = $2`,
      [issuer, subject],
    );
    return row ? toIdentity(row) : null;
  }

  /** 이 사용자가 지금 공급자에 연결한 계정 */
  public async identityOf(userId: string, issuer: string): Promise<OidcIdentity | null> {
    const [row] = await this.db.query<IdentityRow>(
      `SELECT ${COLUMNS} FROM oidc_identities WHERE user_id = $1 AND issuer = $2`,
      [userId, issuer],
    );
    return row ? toIdentity(row) : null;
  }

  public async link(db: DbProvider, userId: string, who: OidcClaims): Promise<void> {
    const now = new Date(this.now).toISOString();
    await db.query(
      `INSERT INTO oidc_identities (id, user_id, issuer, subject, email, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [crypto.randomUUID(), userId, who.issuer, who.subject, who.email, now, now],
    );
  }

  public async touch(identityId: string, email: string | null): Promise<void> {
    await this.db.query('UPDATE oidc_identities SET email = COALESCE($1, email), last_used_at = $2 WHERE id = $3', [
      email,
      new Date(this.now).toISOString(),
      identityId,
    ]);
  }

  /** 이 사용자의 연결을 모두 지운다 (예전 공급자 것까지). 지운 수를 돌려준다 */
  public async unlink(userId: string): Promise<number> {
    const rows = await this.db.query('DELETE FROM oidc_identities WHERE user_id = $1 RETURNING id', [userId]);
    return rows.length;
  }

  /** 지금 공급자에 연결한 활성 사용자 id (관리자만/전체) */
  public async linkedIds(policy: AuthPolicy, opts: { adminsOnly: boolean }): Promise<string[]> {
    if (!policy.oidcIssuer) return [];
    const rows = await this.db.query<{ user_id: string }>(
      `SELECT o.user_id FROM oidc_identities o JOIN users u ON u.id = o.user_id
       WHERE o.issuer = $1 AND u.is_active = TRUE${opts.adminsOnly ? ' AND u.is_admin = TRUE' : ''}`,
      [policy.oidcIssuer],
    );
    return rows.map((r) => r.user_id);
  }

  /** 잠김 방지용: 이 설정으로 실제로 들어올 수 있는 관리자 수. 확인되지 않은 설정이면 0 */
  public async countUsableAdmins(
    policy: AuthPolicy,
    opts: { exceptUserId?: string | undefined; secretChanged?: boolean | undefined } = {},
  ): Promise<number> {
    if (opts.secretChanged || !(await this.proven(policy))) return 0;
    const ids = await this.linkedIds(policy, { adminsOnly: true });
    return ids.filter((id) => id !== opts.exceptUserId).length;
  }
}
