import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import type { DbProvider, JwtSessionManagerImpl } from '@fieldstack/core' with {
  'resolution-mode': 'import',
};

import type { AuditLogService } from '../audit/service';
import { log } from '../middleware/logger';
import { requireAuth } from '../middleware/require-auth';
import { requestIp, sendLocked, type AttemptLimiter } from '../security/attempt-limiter';
import type { AuthPolicy } from '../security/auth-policy';
import {
  confirmMethods,
  identityConfirmed,
  type IdentityConfirmDeps,
} from '../security/identity-confirm';
import { InviteRefused, type InviteLinkService, type InviteLookup } from '../security/invite-links';
import { sendLastLoginMethod, type LoginGuard } from '../security/login-guard';
import { hasPasskeyFactor, hasSecondFactor } from '../security/mfa-gate';
import type { OidcClaims } from '../security/oidc';
import { oidcErrorSummary } from '../security/oidc';
import type { FinishedFlow, OidcFlowInput, OidcFlowService } from '../security/oidc-flow';
import { INVITE_REFUSALS } from './invites';

// ── /auth/oidc — 싱글 사인온 로그인·가입·연결 (5부 F5 ③, 결정 #28) ───────────────
//
//   POST /start          로그인·가입 시작 → 공급자 주소. 초대 링크로 가입하면 inviteToken을 함께
//   POST /link/start     내 계정에 연결 시작 (로그인 + 본인 확인 증표)
//   POST /confirm/start  본인 확인 시작 (로그인) — 비밀번호가 없는 계정이 패스키를 등록할 때 등
//   GET  /callback       공급자가 돌려보내는 곳 → 화면(/#sso/<번호>)으로
//   POST /finish         돌아온 화면이 결과를 꺼낸다. 로그인·가입·연결은 여기서 일어난다.
//                        연결·본인 확인에 성공하면 시작한 로그인의 새 토큰도 함께 준다 (아래 resumeLogin)
//   GET  /               내 연결 상태,  DELETE / 연결 해제 (본인 확인 증표)
//
// 처음 온 사람의 규칙 (남의 이메일로 먼저 가입해 두고 나중에 그 사람의 로그인을 가로채지 못하게):
//   1. (발급자, sub)로 연결된 계정이 있으면 그 계정. 이메일은 보지 않는다.
//   2. 같은 이메일의 계정이 있으면, 공급자가 이메일을 확인했고 그 계정의 이메일도 확인된 것이고
//      그 계정이 이 공급자에 아직 연결되지 않았을 때만 저절로 연결한다. 아니면 막고, 로그인한 뒤 직접 연결하라고 알린다.
//   3. 없으면 회원가입이 켜져 있거나 초대 링크로 왔을 때만 일반 사용자로 만든다.
//
// 2단계 인증: 싱글 사인온은 비밀번호와 같은 "첫 단계"다. TOTP가 있으면 이어서 묻는다. 보안 탭에서 "2단계 인증으로 인정"을 켜면 묻지 않는다.
// 이메일로 저절로 연결하는 첫 로그인은 인정을 켰어도 TOTP를 묻는다 — 공급자 계정만으로 있던 계정의 2단계 인증을 넘지 못하게.

export interface OidcRouterDeps extends IdentityConfirmDeps {
  db: DbProvider;
  jwtManager: JwtSessionManagerImpl;
  attempts: AttemptLimiter;
  audit: AuditLogService;
  inviteLinks: InviteLinkService;
  loginGuard: LoginGuard;
  oidcFlows: OidcFlowService;
}

const StartBody = z.object({
  remember: z.boolean().optional(),
  inviteToken: z.string().min(1).max(200).optional(),
});
const FinishBody = z.object({ id: z.string().regex(/^[0-9a-f]{64}$/) });

interface Refusal {
  status: number;
  code: string;
  error: string;
  audit: string;
}

const REFUSALS = {
  expired: {
    status: 400,
    code: 'OIDC_EXPIRED',
    error: '로그인 시간이 지났거나 이 브라우저에서 시작한 로그인이 아닙니다. 다시 시도하세요.',
    audit: '없거나 만료된 요청',
  },
  cancelled: {
    status: 400,
    code: 'OIDC_CANCELLED',
    error: '싱글 사인온을 취소했습니다.',
    audit: '공급자 화면에서 취소함',
  },
  failed: {
    status: 401,
    code: 'OIDC_FAILED',
    error: '싱글 사인온 공급자의 응답을 확인하지 못했습니다. 다시 시도하고, 계속되면 관리자에게 알리세요.',
    audit: '공급자의 응답을 확인하지 못함',
  },
  email_required: {
    status: 403,
    code: 'OIDC_EMAIL_REQUIRED',
    error: '공급자가 이메일을 알려 주지 않아 계정을 만들 수 없습니다.',
    audit: '공급자가 이메일을 주지 않음',
  },
  account_exists: {
    status: 409,
    code: 'OIDC_ACCOUNT_EXISTS',
    error:
      '같은 이메일의 계정이 이미 있습니다. 그 계정으로 로그인한 뒤 개인 설정에서 싱글 사인온을 연결하세요.',
    audit: '같은 이메일의 계정이 있음 — 확인된 이메일이 아니거나 이미 다른 계정과 연결되어 저절로 연결하지 않음',
  },
  not_registered: {
    status: 403,
    code: 'OIDC_NOT_REGISTERED',
    error: '이 서버에 계정이 없습니다. 회원가입이 꺼져 있으니 관리자에게 초대 링크를 받으세요.',
    audit: '계정이 없고 회원가입이 꺼져 있음',
  },
  disabled: {
    status: 403,
    code: 'ACCOUNT_DISABLED',
    error: '꺼진 계정입니다. 관리자에게 문의하세요.',
    audit: '꺼진(비활성) 계정',
  },
  link_taken: {
    status: 409,
    code: 'OIDC_LINK_TAKEN',
    error: '이 싱글 사인온 계정은 이미 다른 사용자와 연결되어 있습니다.',
    audit: '이미 다른 사용자와 연결된 계정',
  },
  already_linked: {
    status: 409,
    code: 'OIDC_ALREADY_LINKED',
    error: '이미 연결되어 있습니다. 다른 계정으로 바꾸려면 먼저 연결을 해제하세요.',
    audit: '이미 연결되어 있음',
  },
  not_linked: {
    status: 403,
    code: 'OIDC_CONFIRM_MISMATCH',
    error: '내 계정에 연결된 싱글 사인온 계정이 아닙니다.',
    audit: '연결된 계정이 아님',
  },
} as const satisfies Record<string, Refusal>;

/** 처음 온 사람을 받지 않음 */
class SignInRefused extends Error {
  public constructor(public readonly refusal: Refusal) {
    super(refusal.code);
  }
}

export function createOidcRouter(deps: OidcRouterDeps): Router {
  const router = Router();
  const { db, userAuth, jwtManager, attempts, audit, authPolicy, passkeys, oidc, oidcFlows, inviteLinks, identityGrants, loginGuard } = deps;
  const auth = requireAuth(jwtManager);

  const refuse = (res: Response, r: Refusal) =>
    void res.status(r.status).json({ success: false, code: r.code, error: r.error });
  const fail = (res: Response, err: unknown) => {
    log.error('auth', 'single sign-on request failed', err);
    res.status(500).json({ success: false, error: '싱글 사인온을 처리하지 못했습니다. 잠시 뒤에 다시 시도하세요.' });
  };

  // ── 시작 ───────────────────────────────────────────────────

  /** 켜져 있는지·주소를 확인하고 공급자 주소를 답한다 */
  const begin = async (req: Request, res: Response, input: Omit<OidcFlowInput, 'origin'>): Promise<void> => {
    const policy = await authPolicy.get();
    if (!(await oidc.ready(policy))) {
      res.status(403).json({ success: false, code: 'OIDC_LOGIN_DISABLED', error: '싱글 사인온이 꺼져 있습니다.' });
      return;
    }
    // 브라우저는 POST에 늘 Origin을 붙인다. 꾸민 주소로 시작해도 공급자가 등록되지 않은 주소로는 돌려보내지 않는다
    const address = await oidc.address(policy, req.get('origin') ?? '');
    if (!address.ok) {
      res.status(400).json({
        success: false,
        code: 'OIDC_ADDRESS',
        issue: address.issue,
        error: '이 주소에서는 싱글 사인온을 쓸 수 없습니다. 관리자가 정한 주소로 여세요.',
      });
      return;
    }
    let url: string;
    try {
      url = await oidcFlows.begin(policy, { ...input, origin: address.origin }, res);
    } catch (err) {
      log.warn('auth', 'OIDC provider is not reachable', oidcErrorSummary(err));
      res.status(502).json({
        success: false,
        code: 'OIDC_UNREACHABLE',
        error: '싱글 사인온 공급자에 연결하지 못했습니다. 잠시 뒤에 다시 시도하거나 다른 방법으로 로그인하세요.',
      });
      return;
    }
    res.json({ success: true, data: { url } });
  };

  router.post('/start', async (req, res) => {
    const parsed = StartBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, code: 'INVALID_INPUT', error: '요청 값을 확인하세요.' });
      return;
    }
    const { remember = false, inviteToken = null } = parsed.data;
    try {
      if (inviteToken !== null) {
        // 끝난 초대로 공급자까지 갔다 오지 않게 먼저 본다 (없는 토큰은 초대 링크 가입과 같은 제한으로 센다)
        const outcome = await attempts.run<InviteLookup>('invite', requestIp(req), inviteToken, async () => {
          const found = await inviteLinks.lookup(inviteToken);
          return { kind: !found.ok && found.problem === 'invalid' ? 'failure' : 'neutral', value: found };
        });
        if (outcome.status === 'locked') return sendLocked(res, outcome.retryAfterSeconds);
        if (outcome.status === 'failure' && outcome.lockedForSeconds) return sendLocked(res, outcome.lockedForSeconds);
        const found = outcome.value;
        if (!found?.ok) return refuse(res, INVITE_REFUSALS[found?.problem ?? 'invalid']);
      }
      await begin(req, res, { purpose: 'login', remember, inviteToken, session: null });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/link/start', auth, async (req, res) => {
    try {
      if (!identityConfirmed(deps, req, res)) return;
      const { userId, sessionId } = req.auth!;
      if (await oidc.identityOf(userId, (await authPolicy.get()).oidcIssuer)) return refuse(res, REFUSALS.already_linked);
      await begin(req, res, { purpose: 'link', remember: false, inviteToken: null, session: { userId, sessionId } });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/confirm/start', auth, async (req, res) => {
    try {
      const { userId, sessionId } = req.auth!;
      if (!(await confirmMethods(deps, userId, null)).oidc) {
        res.status(403).json({ success: false, code: 'CONFIRM_METHOD', error: '이 방법으로는 본인 확인을 할 수 없습니다.' });
        return;
      }
      await begin(req, res, { purpose: 'confirm', remember: false, inviteToken: null, session: { userId, sessionId } });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── 돌아옴 ─────────────────────────────────────────────────

  router.get('/callback', async (req, res) => {
    let id: string | null = null;
    try {
      id = await oidcFlows.callback(req);
    } catch (err) {
      log.error('auth', 'OIDC callback failed', err);
    }
    res.setHeader('Cache-Control', 'no-store');
    // 이 주소에는 인증 코드가 있다 — 다음 화면이 부르는 곳에 알려지지 않게
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(303, `/#sso/${id ?? 'expired'}`);
  });

  // ── 마치기 ─────────────────────────────────────────────────

  /**
   * 로그인한 채로 시작한 흐름(연결·본인 확인)을 시작한 세션으로 이어 간다. 시작한 브라우저인지는 흐름 쿠키가 이미 확인했다.
   *
   * 화면이 보낸 토큰에 기대지 않는다: 공급자에 갔다 오면 브라우저가 예전 sessionStorage를 돌려주는 일이 있어
   * (Chrome·Edge, 서비스 워커 + 뒤로 가기 캐시) 토큰이 없거나 예전 것일 수 있다.
   * 그래도 토큰이 다른 세션의 것으로 확인되면 받지 않고, 시작한 세션이 그사이 끝났으면(로그아웃 등) 되살리지 않는다.
   */
  const continueSession = async (req: Request, flow: FinishedFlow): Promise<boolean> => {
    if (!flow.session) return false;
    const header = req.headers.authorization;
    const sent = header?.startsWith('Bearer ')
      ? await jwtManager.verifyAccessToken(header.slice(7)).catch(() => null)
      : null;
    if (sent && (sent.userId !== flow.session.userId || sent.sessionId !== flow.session.sessionId)) return false;
    if (!(await jwtManager.isSessionAlive(flow.session))) return false;
    req.auth = { ...flow.session };
    return true;
  };

  /**
   * 연결·본인 확인을 마친 화면에 시작한 세션의 새 토큰을 준다 (새 세션이 아님). 화면이 가진 토큰이 맞는지 서버는 알 수 없어
   * (액세스 토큰은 통해도 리프레시 토큰은 예전 것일 수 있음) 늘 준다. 실패한 흐름에는 주지 않는다.
   */
  const resumeLogin = async (req: Request, policy: AuthPolicy) => {
    const session = req.auth!;
    const user = await userAuth.getUserSummary(session.userId);
    const reissued = user && (await jwtManager.reissueTokens(session));
    if (!reissued) return null;
    return {
      ...reissued,
      email: user.email,
      isAdmin: user.isAdmin,
      isTempPassword: user.isTempPassword && (await userAuth.hasPassword(session.userId)),
      mfaSetupRequired: policy.requireMfa && !(await hasSecondFactor(deps, policy, session.userId)),
    };
  };

  router.post('/finish', async (req, res) => {
    const parsed = FinishBody.safeParse(req.body);
    if (!parsed.success) return refuse(res, REFUSALS.expired);
    res.setHeader('Cache-Control', 'no-store');
    try {
      const flow = oidcFlows.take(req, res, parsed.data.id);
      if (!flow) {
        await audit.recordFor(req, { action: 'auth.login.oidc', result: 'failure', actor: null, detail: REFUSALS.expired.audit });
        return refuse(res, REFUSALS.expired);
      }
      const { outcome, purpose } = flow;
      if (purpose !== 'login' && !(await continueSession(req, flow))) return refuse(res, REFUSALS.expired);
      const policy = await authPolicy.get();
      // 공급자에 갔다 오는 사이에 관리자가 끄거나 공급자를 바꿨으면 받지 않는다
      const stale = !(await oidc.ready(policy)) || (outcome.ok && outcome.claims.issuer !== policy.oidcIssuer);
      if (stale || !outcome.ok) {
        const refusal = REFUSALS[outcome.ok ? 'expired' : outcome.reason];
        const action = purpose === 'login' ? 'auth.login.oidc' : purpose === 'link' ? 'oidc.link' : 'passkey.confirm';
        await audit.recordFor(req, { action, result: 'failure', ...(purpose === 'login' ? { actor: null } : {}), detail: refusal.audit });
        return refuse(res, refusal);
      }
      if (purpose === 'login') await finishLogin(req, res, flow, policy, outcome.claims);
      else if (purpose === 'link') await finishLink(req, res, policy, outcome.claims);
      else await finishConfirm(req, res, policy, outcome.claims);
    } catch (err) {
      fail(res, err);
    }
  });

  /** 이 사람의 계정을 찾거나 만든다. autoLink: 로그인이 끝나면 이메일이 같은 기존 계정에 연결해야 함 */
  const resolveAccount = async (
    policy: AuthPolicy,
    who: OidcClaims,
    inviteToken: string | null,
  ): Promise<{ userId: string; autoLink: boolean; created: string | null }> => {
    const linked = await oidc.findBySubject(who.issuer, who.subject);
    if (linked) {
      await oidc.touch(linked.id, who.email);
      return { userId: linked.userId, autoLink: false, created: null };
    }
    const { email } = who;
    if (!email) throw new SignInRefused(REFUSALS.email_required);

    const same = await userAuth.findAccountsByEmail(email);
    if (same.length > 0) {
      const [account] = same;
      const safe =
        same.length === 1 && who.emailVerified && account!.emailVerified && !(await oidc.identityOf(account!.id, who.issuer));
      if (!safe) throw new SignInRefused(REFUSALS.account_exists);
      return { userId: account!.id, autoLink: true, created: null };
    }

    const create = async (emailVerified: boolean) => {
      const insert = await userAuth.prepareMember({ email, displayName: who.name, password: null, emailVerified });
      return async (tx: DbProvider) => {
        const userId = await insert(tx);
        await oidc.link(tx, userId, who);
        return userId;
      };
    };
    if (inviteToken !== null) {
      const found = await inviteLinks.lookup(inviteToken);
      if (!found.ok) throw new InviteRefused(found.problem);
      const { invite } = found;
      if (invite.email && invite.email !== email) throw new SignInRefused(INVITE_REFUSALS.email_mismatch);
      const userId = await inviteLinks.redeem(invite.id, email, await create(who.emailVerified || invite.email !== null));
      return { userId, autoLink: false, created: `초대 링크${invite.note ? ` "${invite.note}"` : ''} — 싱글 사인온으로 가입` };
    }
    if (!policy.registration) throw new SignInRefused(REFUSALS.not_registered);
    const insert = await create(who.emailVerified);
    return { userId: await db.transaction(insert), autoLink: false, created: '싱글 사인온으로 가입' };
  };

  const finishLogin = async (
    req: Request,
    res: Response,
    flow: FinishedFlow,
    policy: AuthPolicy,
    who: OidcClaims,
  ): Promise<void> => {
    const action = 'auth.login.oidc' as const;
    const provider = policy.oidcDisplayName;
    let account: Awaited<ReturnType<typeof resolveAccount>>;
    try {
      account = await resolveAccount(policy, who, flow.inviteToken);
    } catch (err) {
      const refusal =
        err instanceof SignInRefused
          ? err.refusal
          : err instanceof InviteRefused
            ? err.reason === 'taken'
              ? REFUSALS.account_exists
              : INVITE_REFUSALS[err.reason]
            : null;
      if (!refusal) throw err;
      await audit.recordFor(req, { action, result: 'failure', actor: { userId: null, email: who.email }, detail: `${provider} — ${refusal.audit}` });
      return refuse(res, refusal);
    }

    const { userId, autoLink, created } = account;
    const actor = { userId, email: await userAuth.findUserEmail(userId) };
    if (created) {
      log.success('auth', 'signup by single sign-on', { email: actor.email });
      await audit.recordFor(req, {
        action: 'auth.register',
        actor,
        target: `user:${userId} ${actor.email ?? ''}`,
        detail: `${created}, ${(await userAuth.getUserSummary(userId))?.emailVerified ? '이메일 확인됨' : '이메일 확인 안 됨'}`,
      });
    }

    let login: Awaited<ReturnType<typeof userAuth.completeExternalLogin>>;
    try {
      login = await userAuth.completeExternalLogin(userId, {
        remember: flow.remember,
        secondFactorDone: policy.oidcTrustMfa && !autoLink,
        needsPasskey: async (id) => policy.requireMfa && (await hasPasskeyFactor(deps, policy, id)),
        beforeSession: async () => {
          if (autoLink) await oidc.link(db, userId, who);
        },
      });
    } catch (err) {
      if ((err as Error).message !== 'Account is disabled') throw err;
      await audit.recordFor(req, { action, result: 'failure', actor, detail: `${provider} — ${REFUSALS.disabled.audit}` });
      return refuse(res, REFUSALS.disabled);
    }

    if (login.type === 'passkey_required') {
      await audit.recordFor(req, { action, result: 'failure', actor, detail: `${provider} — 2단계 인증 요구로 패스키 로그인 필요` });
      res.status(403).json({
        success: false,
        code: 'PASSKEY_REQUIRED',
        hosts: await passkeys.usableHosts(userId),
        error: '이 계정은 2단계 인증이 필요합니다. 패스키로 로그인하세요.',
      });
      return;
    }
    if (login.type === 'totp_required') {
      // 끝났을 때(/auth/totp/verify) 로그인을 남기고, 필요하면 그때 연결한다
      oidcFlows.awaitTotp(login.challengeId, { userId, link: autoLink ? who : null });
      log.info('auth', 'single sign-on → TOTP required', { email: actor.email });
      res.json({ success: true, data: { type: 'totp_required', challengeId: login.challengeId, email: actor.email, remember: flow.remember } });
      return;
    }

    log.success('auth', 'single sign-on success', { email: actor.email });
    if (autoLink)
      await audit.recordFor(req, { action: 'oidc.link', actor, detail: `${provider} — 확인된 이메일이 같아 저절로 연결` });
    const mfaSetupRequired = policy.requireMfa && !(await hasSecondFactor(deps, policy, userId));
    await audit.recordFor(req, { action, actor, detail: mfaSetupRequired ? `${provider} — 2단계 인증 등록 필요` : provider });
    res.json({
      success: true,
      data: {
        type: 'session',
        tokens: login.tokens,
        email: actor.email,
        isAdmin: login.isAdmin,
        isTempPassword: login.isTempPassword,
        mfaSetupRequired,
        remember: flow.remember,
      },
    });
  };

  const finishLink = async (req: Request, res: Response, policy: AuthPolicy, who: OidcClaims): Promise<void> => {
    const { userId } = req.auth!;
    const taken = await oidc.findBySubject(who.issuer, who.subject);
    const refusal =
      taken && taken.userId !== userId
        ? REFUSALS.link_taken
        : taken || (await oidc.identityOf(userId, who.issuer))
          ? REFUSALS.already_linked
          : null;
    if (refusal) {
      await audit.recordFor(req, { action: 'oidc.link', result: 'failure', detail: refusal.audit });
      return refuse(res, refusal);
    }
    await oidc.link(db, userId, who);
    await audit.recordFor(req, { action: 'oidc.link', detail: `본인이 연결 (${who.email ?? '이메일 없음'})` });
    const login = await resumeLogin(req, policy);
    if (!login) return refuse(res, REFUSALS.expired);
    res.json({ success: true, data: { type: 'linked', login } });
  };

  const finishConfirm = async (req: Request, res: Response, policy: AuthPolicy, who: OidcClaims): Promise<void> => {
    const { userId, sessionId } = req.auth!;
    const linked = await oidc.findBySubject(who.issuer, who.subject);
    if (linked?.userId !== userId || !(await confirmMethods(deps, userId, null)).oidc) {
      await audit.recordFor(req, { action: 'passkey.confirm', result: 'failure', detail: `싱글 사인온 — ${REFUSALS.not_linked.audit}` });
      return refuse(res, REFUSALS.not_linked);
    }
    const login = await resumeLogin(req, policy);
    if (!login) return refuse(res, REFUSALS.expired);
    res.json({ success: true, data: { type: 'confirmed', ...identityGrants.issue(userId, sessionId), login } });
  };

  // ── 내 연결 ──────────────────────────────────────────────────

  /** GET /auth/oidc?origin=<지금 연 주소> */
  router.get('/', auth, async (req, res) => {
    try {
      const { userId } = req.auth!;
      const origin = String(req.query['origin'] ?? '');
      const policy = await authPolicy.get();
      const info = await oidc.loginInfo(policy, origin);
      const linked = await oidc.identityOf(userId, policy.oidcIssuer);
      const address = await passkeys.originAddress(origin);
      res.json({
        success: true,
        data: {
          enabled: info !== null,
          displayName: policy.oidcDisplayName,
          issue: info?.issue ?? null,
          linked: linked && { email: linked.email, createdAt: linked.createdAt, lastUsedAt: linked.lastUsedAt },
          confirmMethods: await confirmMethods(deps, userId, address.ok ? address.rpId : null),
        },
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/', auth, async (req, res) => {
    try {
      const { userId } = req.auth!;
      const policy = await authPolicy.get();
      const linked = await oidc.identityOf(userId, policy.oidcIssuer);
      if (!linked) {
        res.status(404).json({ success: false, code: 'OIDC_NOT_LINKED', error: '연결된 싱글 사인온 계정이 없습니다.' });
        return;
      }
      // 막힐 요청에 본인 확인을 묻지 않게 먼저 본다
      const otherWay =
        (policy.passwordLogin && (await userAuth.hasPassword(userId))) || (await hasPasskeyFactor(deps, policy, userId));
      if (!otherWay) {
        res.status(400).json({
          success: false,
          code: 'LAST_OWN_LOGIN_METHOD',
          error: '싱글 사인온이 이 계정의 유일한 로그인 방법이라 해제할 수 없습니다. 먼저 패스키를 등록하거나, 관리자에게 비밀번호 설정 토큰을 받아 비밀번호를 정하세요.',
        });
        return;
      }
      const change = { withoutOidcOf: userId };
      if (await loginGuard.locksOut(change)) return sendLastLoginMethod(res);
      if (!identityConfirmed(deps, req, res)) return;
      if (!(await loginGuard.apply(change, async () => void (await oidc.unlink(userId))))) return sendLastLoginMethod(res);
      await audit.recordFor(req, { action: 'oidc.unlink', detail: `본인이 해제 (${linked.email ?? '이메일 없음'})` });
      res.json({ success: true });
    } catch (err) {
      fail(res, err);
    }
  });

  return router;
}
