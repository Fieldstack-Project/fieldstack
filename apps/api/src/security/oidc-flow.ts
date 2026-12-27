import crypto from 'node:crypto';

import type { Request, Response } from 'express';

import { log } from '../middleware/logger';
import type { AuthPolicy, AuthPolicyService } from './auth-policy';
import { oidcErrorSummary, type OidcClaims, type OidcService } from './oidc';

// ── 싱글 사인온 한 번의 흐름 (Authorization Code + PKCE) ────────────────────
//
//   1. begin    : state·nonce·PKCE 값을 만들어 서버 메모리에 두고, 공급자 주소와 확인 쿠키를 준다.
//   2. callback : 공급자가 브라우저를 돌려보낸 곳. state·쿠키를 보고, code를 토큰으로 바꾸고, id_token을 확인해
//                 "누구인지"(OidcClaims)만 적어 둔다. 계정을 만들거나 로그인시키지는 않는다.
//   3. finish   : 돌아온 화면이 흐름 번호로 결과를 한 번만 꺼낸다. 로그인·가입·연결은 이때 routes/oidc.ts가 한다.
//
// 세션 토큰은 주소에 싣지 않는다. 돌아온 주소(#sso/<번호>)에는 흐름 번호만 있고, 번호만으로는 결과를 꺼낼 수 없다 —
// 시작한 브라우저의 HttpOnly 쿠키가 함께 있어야 한다. 남이 시작한 로그인을 내 브라우저에서 마치게 하는 공격(로그인 CSRF)도 이 쿠키로 막는다.
// 로그인한 채 시작한 흐름(연결·본인 확인)은 마칠 때 그 로그인의 새 토큰도 준다(routes/oidc.ts) — 돌아온 뒤 2분 안에만 꺼낼 수 있다.
// 흐름은 메모리에만 10분. 서버를 다시 켜면 다시 누르면 된다 (DB·백업에 남지 않음).

export const OIDC_FLOW_TTL_MS = 10 * 60_000;
/** 연결·본인 확인: 공급자에서 돌아온 뒤 화면이 결과를 꺼낼 수 있는 시간 (보통 바로 꺼낸다) */
export const OIDC_RESULT_TTL_MS = 2 * 60_000;
const MAX_FLOWS = 10_000;
const COOKIE_PATH = '/auth/oidc';

/** login: 로그인·가입 · link: 내 계정에 연결 · confirm: 패스키·연결을 바꾸기 전 본인 확인 */
export type OidcPurpose = 'login' | 'link' | 'confirm';

export type OidcFlowFailure = 'cancelled' | 'failed';

export interface OidcFlowInput {
  purpose: OidcPurpose;
  /** 확인을 마친 주소 (security/oidc.ts address) */
  origin: string;
  remember: boolean;
  /** 초대 링크로 시작했으면 그 토큰 — 공급자나 주소에는 싣지 않는다 */
  inviteToken: string | null;
  /** link·confirm: 시작한 사용자와 세션. 마칠 때도 같아야 한다 */
  session: { userId: string; sessionId: string } | null;
}

export type OidcOutcome = { ok: true; claims: OidcClaims } | { ok: false; reason: OidcFlowFailure };

interface FlowRecord extends OidcFlowInput {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  /** 쿠키 값의 해시 */
  browser: string;
  expiresAt: number;
  startedAt: number;
  /** 공급자에서 돌아왔는지 — state는 한 번만 쓴다 */
  returned: boolean;
  outcome: OidcOutcome | null;
}

export interface FinishedFlow extends OidcFlowInput {
  outcome: OidcOutcome;
}

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const cookieName = (flowId: string) => `fs_oidc_${flowId.slice(0, 16)}`;

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

function sameBrowser(req: Request, flowId: string, flow: FlowRecord): boolean {
  const value = readCookie(req, cookieName(flowId));
  return value !== null && crypto.timingSafeEqual(Buffer.from(sha256(value)), Buffer.from(flow.browser));
}

/** 싱글 사인온 뒤 TOTP를 기다리는 로그인. link가 있으면 코드를 맞힌 뒤에 연결한다 (2단계 인증 전에는 아무것도 붙이지 않음) */
export interface PendingTotp {
  userId: string;
  link: OidcClaims | null;
}

export class OidcFlowService {
  private readonly flows = new Map<string, FlowRecord>();
  private readonly pendingTotp = new Map<string, PendingTotp & { expiresAt: number }>();

  public constructor(
    private readonly oidc: OidcService,
    private readonly authPolicy: AuthPolicyService,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** 공급자로 보낼 주소. 공급자에 닿지 않으면 던진다 */
  public async begin(policy: AuthPolicy, input: OidcFlowInput, res: Response): Promise<string> {
    const { OIDC_CALLBACK_PATH } = await import('@fieldstack/core');
    const client = await import('openid-client');
    const config = await this.oidc.client(policy);
    if (!config) throw new Error('OIDC provider is not configured');

    const state = client.randomState();
    const nonce = client.randomNonce();
    const codeVerifier = client.randomPKCECodeVerifier();
    const redirectUri = `${input.origin}${OIDC_CALLBACK_PATH}`;
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri,
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: 'S256',
      // 본인 확인은 공급자에서도 다시 로그인하게 한다. Google은 login을 받지 않아 계정 고르기로
      ...(input.purpose === 'confirm'
        ? { prompt: policy.oidcIssuer === 'https://accounts.google.com' ? 'select_account' : 'login' }
        : {}),
    });

    const now = this.now();
    // 넣은 순서 = 끝나는 순서. 끝난 것과 넘치는 것을 앞에서부터 지운다
    for (const [id, f] of this.flows) {
      if (f.expiresAt > now && this.flows.size < MAX_FLOWS) break;
      this.flows.delete(id);
    }
    const flowId = sha256(state);
    const browser = crypto.randomBytes(32).toString('base64url');
    this.flows.set(flowId, {
      ...input,
      state,
      nonce,
      codeVerifier,
      redirectUri,
      browser: sha256(browser),
      startedAt: now,
      expiresAt: now + OIDC_FLOW_TTL_MS,
      returned: false,
      outcome: null,
    });
    // Lax: 공급자에서 돌아오는 이동(GET)에는 실리고, 다른 사이트가 보내는 요청에는 실리지 않는다
    res.cookie(cookieName(flowId), browser, {
      httpOnly: true,
      sameSite: 'lax',
      secure: input.origin.startsWith('https:'),
      path: COOKIE_PATH,
      maxAge: OIDC_FLOW_TTL_MS,
    });
    return url.href;
  }

  /** 돌아온 요청을 처리하고, 화면이 결과를 꺼낼 번호를 돌려준다. 모르는·지난 요청이면 null */
  public async callback(req: Request): Promise<string | null> {
    const query = new URL(req.originalUrl, 'http://callback.invalid').searchParams;
    const flowId = sha256(query.get('state') ?? '');
    const flow = this.flows.get(flowId);
    if (!flow || flow.returned || flow.expiresAt <= this.now()) return null;
    if (!sameBrowser(req, flowId, flow)) {
      log.warn('auth', 'OIDC callback from a browser that did not start it');
      return null;
    }
    flow.returned = true;
    flow.outcome = await this.exchange(flow, query);
    if (flow.session) flow.expiresAt = Math.min(flow.expiresAt, this.now() + OIDC_RESULT_TTL_MS);
    return flowId;
  }

  private async exchange(flow: FlowRecord, query: URLSearchParams): Promise<OidcOutcome> {
    const client = await import('openid-client');
    try {
      const policy = await this.authPolicy.get();
      const config = policy.oidcLogin ? await this.oidc.client(policy) : null;
      if (!config) return { ok: false, reason: 'failed' };
      const url = new URL(flow.redirectUri);
      url.search = query.toString();
      // state·iss(응답)·PKCE와 id_token의 서명·iss·aud·exp·nonce는 라이브러리가 확인한다
      const tokens = await client.authorizationCodeGrant(config, url, {
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        pkceCodeVerifier: flow.codeVerifier,
        idTokenExpected: true,
      });
      const id = tokens.claims();
      if (!id) return { ok: false, reason: 'failed' };
      await this.oidc.markProven(policy);

      // 본인 확인: 공급자가 언제 로그인했는지 알려 주면, 방금 한 것인지 본다 (시계 차이 1분)
      if (flow.purpose === 'confirm' && typeof id.auth_time === 'number' && id.auth_time * 1000 < flow.startedAt - 60_000) {
        log.warn('auth', 'OIDC confirm: provider did not sign in again');
        return { ok: false, reason: 'failed' };
      }

      // 이메일은 id_token에 없고 UserInfo에만 있는 공급자가 있다. 이메일과 "확인됨"은 같은 곳에서 읽는다
      let profile: Record<string, unknown> = id;
      if (typeof id['email'] !== 'string' && config.serverMetadata().userinfo_endpoint)
        profile = await client.fetchUserInfo(config, tokens.access_token, id.sub);
      const email = typeof profile['email'] === 'string' ? profile['email'].trim().toLowerCase() : '';
      const name = [profile['name'], id['name']].find((v): v is string => typeof v === 'string' && v.trim() !== '');
      return {
        ok: true,
        claims: {
          issuer: id.iss,
          subject: id.sub,
          email: /^[^\s@]+@[^\s@]+$/.test(email) && email.length <= 254 ? email : null,
          // 글자 "true"로 주는 공급자가 있다. 그 밖의 값과 없는 값은 확인 안 됨
          emailVerified: profile['email_verified'] === true || profile['email_verified'] === 'true',
          name: name ? name.trim().slice(0, 60) : null,
        },
      };
    } catch (err) {
      const summary = oidcErrorSummary(err);
      log.warn('auth', 'OIDC callback rejected', summary);
      const cancelled = err instanceof client.AuthorizationResponseError && err.error === 'access_denied';
      return { ok: false, reason: cancelled ? 'cancelled' : 'failed' };
    }
  }

  /** 결과를 한 번만 꺼낸다. 없는 번호·다른 브라우저·지난 것이면 null */
  public take(req: Request, res: Response, flowId: string): FinishedFlow | null {
    const flow = this.flows.get(flowId);
    if (!flow?.outcome || !sameBrowser(req, flowId, flow)) return null;
    this.flows.delete(flowId);
    res.clearCookie(cookieName(flowId), { path: COOKIE_PATH });
    if (flow.expiresAt <= this.now()) return null;
    const { purpose, origin, remember, inviteToken, session, outcome } = flow;
    return { purpose, origin, remember, inviteToken, session, outcome };
  }

  public awaitTotp(challengeId: string, pending: PendingTotp): void {
    const now = this.now();
    for (const [id, p] of this.pendingTotp) if (p.expiresAt <= now) this.pendingTotp.delete(id);
    this.pendingTotp.set(challengeId, { ...pending, expiresAt: now + OIDC_FLOW_TTL_MS });
  }

  /** 이 TOTP 챌린지가 싱글 사인온에서 온 것이면 그 정보 (한 번만) */
  public takeTotp(challengeId: string): PendingTotp | null {
    const pending = this.pendingTotp.get(challengeId);
    this.pendingTotp.delete(challengeId);
    return pending && pending.expiresAt > this.now() ? pending : null;
  }
}
