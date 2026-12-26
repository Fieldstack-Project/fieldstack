import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import type { UserAuthService } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { AuditLogService } from '../audit/service';
import { log } from '../middleware/logger';
import {
  requestIp,
  sendLocked,
  type AttemptCheck,
  type AttemptLimiter,
} from '../security/attempt-limiter';
import type { AuthPolicyService } from '../security/auth-policy';
import type { OidcService } from '../security/oidc';
import {
  InviteRefused,
  type InviteLink,
  type InviteLinkService,
  type InviteProblem,
} from '../security/invite-links';
import {
  PasskeyNameSchema,
  RegistrationResponseSchema,
  type PasskeyService,
  type RegisterFailure,
} from '../security/passkeys';
import { NewPasswordSchema, rejectWeakPassword } from '../security/password-rules';
import { REGISTER_ERRORS, sendAddressIssue } from './passkeys';

// ── /auth/invite — 초대 링크로 가입 (로그인 전, 결정 #28 바뀜 줄) ──────────────
//
// 회원가입이 꺼져 있어도 된다. 토큰은 주소의 # 뒤에 있다가 본문으로만 온다 (주소·접속 기록에 남지 않게).
//   POST /check            링크가 쓸 수 있는지, 정해진 이메일, 이 서버·이 주소에서 고를 수 있는 가입 방법
//   POST /register         비밀번호로 가입 (이어서 화면이 평소처럼 로그인 — 2단계 인증 요구도 그대로 걸림)
//   POST /passkey/options  패스키로 가입: 계정 id를 미리 정한 챌린지
//   싱글 사인온으로 가입    POST /auth/oidc/start에 이 토큰을 넣어 시작한다 (routes/oidc.ts)
//   POST /passkey/verify   패스키를 확인하고 계정·패스키를 함께 만든 뒤 바로 로그인 (2단계 인증을 거친 것으로 봄)
//
// 시도 제한은 IP와 링크 기준: 없는 토큰, 정해진 것과 다른 이메일, 이미 있는 이메일을 실패로 센다.

const TokenSchema = z.string().min(1).max(200);
export const SignupEmailSchema = z.string().trim().toLowerCase().email().max(254);
export const DisplayNameSchema = z.string().trim().min(1).max(60);

const CheckBody = z.object({ token: TokenSchema });
const PersonBody = z.object({
  token: TokenSchema,
  email: SignupEmailSchema,
  displayName: DisplayNameSchema,
});
const RegisterBody = PersonBody.extend({ password: NewPasswordSchema });
const PasskeyVerifyBody = z.object({
  token: TokenSchema,
  challengeId: z.string().uuid(),
  response: RegistrationResponseSchema,
  name: PasskeyNameSchema,
});

export interface InviteRouterDeps {
  userAuth: UserAuthService;
  attempts: AttemptLimiter;
  audit: AuditLogService;
  authPolicy: AuthPolicyService;
  passkeys: PasskeyService;
  oidc: OidcService;
  inviteLinks: InviteLinkService;
}

type Refusal = InviteProblem | 'email_mismatch' | 'taken';

/** 초대 링크를 받지 않은 이유 (싱글 사인온 가입도 씀) */
export const INVITE_REFUSALS: Record<
  Exclude<Refusal, 'taken'>,
  { status: number; code: string; error: string; audit: string }
> = {
  invalid: {
    status: 404,
    code: 'INVITE_INVALID',
    error: '없는 초대 링크입니다. 주소가 잘리지 않았는지 확인하세요.',
    audit: '없는 초대 링크',
  },
  expired: {
    status: 410,
    code: 'INVITE_EXPIRED',
    error: '기간이 지난 초대 링크입니다. 관리자에게 새 링크를 받으세요.',
    audit: '기간이 지난 초대 링크',
  },
  used_up: {
    status: 410,
    code: 'INVITE_USED_UP',
    error: '이미 다 쓴 초대 링크입니다. 관리자에게 새 링크를 받으세요.',
    audit: '다 쓴 초대 링크',
  },
  revoked: {
    status: 410,
    code: 'INVITE_REVOKED',
    error: '관리자가 취소한 초대 링크입니다.',
    audit: '취소된 초대 링크',
  },
  email_mismatch: {
    status: 403,
    code: 'INVITE_EMAIL_MISMATCH',
    error: '이 초대 링크는 정해진 이메일로만 가입할 수 있습니다.',
    audit: '초대에 정해진 것과 다른 이메일',
  },
};

export function sendEmailTaken(res: Response): void {
  res.status(409).json({
    success: false,
    code: 'EMAIL_TAKEN',
    error:
      '이미 가입된 이메일입니다. 로그인하거나, 비밀번호를 잊었으면 관리자에게 복구를 요청하세요.',
  });
}

export function createInviteRouter(deps: InviteRouterDeps): Router {
  const router = Router();
  const { userAuth, attempts, audit, authPolicy, passkeys, oidc, inviteLinks } = deps;

  const invalid = (res: Response) =>
    void res.status(400).json({
      success: false,
      code: 'INVALID_INPUT',
      error: '이메일·이름과 요청 값을 확인하세요.',
    });
  const fail = (res: Response, err: unknown) => {
    log.error('auth', 'invite signup failed', err);
    res
      .status(500)
      .json({ success: false, error: '가입하지 못했습니다. 잠시 뒤에 다시 시도하세요.' });
  };

  /**
   * 시도 제한 안에서 링크(와 이메일)를 확인하고 work를 부른다.
   * 거절이면 감사 로그(가입을 시도한 때만)와 답까지 마치고 null을 돌려준다.
   */
  const withInvite = async <T>(
    req: Request,
    res: Response,
    token: string,
    email: string | null,
    work: (invite: InviteLink) => Promise<T>,
  ): Promise<{ value: T } | null> => {
    type Result = { refused: Refusal } | { value: T };
    const outcome = await attempts.run<Result>(
      'invite',
      requestIp(req),
      token,
      async (): Promise<AttemptCheck<Result>> => {
        const found = await inviteLinks.lookup(token);
        if (!found.ok) {
          // 끝난 링크는 진짜 토큰을 가진 사람이므로 세지 않는다
          const kind = found.problem === 'invalid' ? 'failure' : 'neutral';
          return { kind, value: { refused: found.problem } };
        }
        const { invite } = found;
        if (email && invite.email && invite.email !== email)
          return { kind: 'failure', value: { refused: 'email_mismatch' } };
        if (email && (await userAuth.emailTaken(email)))
          return { kind: 'failure', value: { refused: 'taken' } };
        try {
          return { kind: 'neutral', value: { value: await work(invite) } };
        } catch (err) {
          if (err instanceof InviteRefused)
            return { kind: 'neutral', value: { refused: err.reason } };
          throw err;
        }
      },
    );

    if (outcome.status !== 'locked' && outcome.value && 'value' in outcome.value)
      return outcome.value;
    const reason: Refusal =
      outcome.status !== 'locked' && outcome.value && 'refused' in outcome.value
        ? outcome.value.refused
        : 'invalid';
    if (email) {
      const detail =
        outcome.status === 'locked'
          ? '시도 제한으로 잠김'
          : reason === 'taken'
            ? '이미 있는 이메일'
            : INVITE_REFUSALS[reason].audit;
      await audit.recordFor(req, {
        action: 'auth.register',
        result: 'failure',
        actor: { userId: null, email },
        detail: `초대 링크 — ${detail}`,
      });
    }
    const wait =
      outcome.status === 'locked'
        ? outcome.retryAfterSeconds
        : outcome.status === 'failure'
          ? outcome.lockedForSeconds
          : undefined;
    if (wait) sendLocked(res, wait);
    else if (reason === 'taken') sendEmailTaken(res);
    else {
      const { status, code, error } = INVITE_REFUSALS[reason];
      res.status(status).json({ success: false, code, error });
    }
    return null;
  };

  const recordSignup = async (
    req: Request,
    invite: InviteLink,
    user: { userId: string; email: string },
    how: string,
  ) => {
    log.success('auth', 'signup by invite link', { email: user.email });
    await audit.recordFor(req, {
      action: 'auth.register',
      actor: user,
      target: `user:${user.userId} ${user.email}`,
      detail: [
        `초대 링크${invite.note ? ` "${invite.note}"` : ''} — ${how}`,
        invite.email ? '관리자가 정한 이메일 (확인됨)' : '이메일 확인 안 됨',
      ].join(', '),
    });
  };

  router.post('/check', async (req, res) => {
    const parsed = CheckBody.safeParse(req.body);
    if (!parsed.success) return invalid(res);
    try {
      const found = await withInvite(req, res, parsed.data.token, null, async (invite) => invite);
      if (!found) return;
      const policy = await authPolicy.get();
      const address = await passkeys.requestAddress(req);
      res.json({
        success: true,
        data: {
          email: found.value.email,
          expiresAt: found.value.expiresAt,
          passwordLogin: policy.passwordLogin,
          passkeyLogin: policy.passkeyLogin,
          // 이 주소에서 패스키를 쓸 수 없으면 그 이유
          passkeyIssue: address.ok ? null : address.issue,
          oidc: await oidc.loginInfo(policy, req.get('origin') ?? ''),
        },
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/register', async (req, res) => {
    const parsed = RegisterBody.safeParse(req.body);
    if (!parsed.success) return invalid(res);
    const { token, email, displayName, password } = parsed.data;
    try {
      if (!(await authPolicy.get()).passwordLogin) {
        res.status(403).json({
          success: false,
          code: 'PASSWORD_LOGIN_DISABLED',
          error: '비밀번호 로그인이 꺼져 있습니다. 패스키로 가입하세요.',
        });
        return;
      }
      if (await rejectWeakPassword(res, password)) return;
      const done = await withInvite(req, res, token, email, async (invite) => {
        const emailVerified = invite.email !== null;
        const insert = await userAuth.prepareMember({
          email,
          displayName,
          password,
          emailVerified,
        });
        return { invite, userId: await inviteLinks.redeem(invite.id, email, insert) };
      });
      if (!done) return;
      const { invite, userId } = done.value;
      await recordSignup(req, invite, { userId, email }, '비밀번호로 가입');
      res
        .status(201)
        .json({ success: true, data: { userId, email, emailVerified: invite.email !== null } });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── 패스키로 가입 ─────────────────────────────────────────────

  const passkeyEnabled = async (res: Response): Promise<boolean> => {
    if ((await authPolicy.get()).passkeyLogin) return true;
    res.status(403).json({
      success: false,
      code: 'PASSKEY_LOGIN_DISABLED',
      error: '패스키 로그인이 꺼져 있습니다.',
    });
    return false;
  };

  router.post('/passkey/options', async (req, res) => {
    const parsed = PersonBody.safeParse(req.body);
    if (!parsed.success) return invalid(res);
    const { token, email, displayName } = parsed.data;
    try {
      if (!(await passkeyEnabled(res))) return;
      const address = await passkeys.requestAddress(req);
      if (!address.ok) return sendAddressIssue(res, address.issue);
      const start = await withInvite(req, res, token, email, (invite) =>
        passkeys.signupOptions({ inviteId: invite.id, email, displayName }, address),
      );
      if (start) res.json({ success: true, data: start.value });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/passkey/verify', async (req, res) => {
    const parsed = PasskeyVerifyBody.safeParse(req.body);
    if (!parsed.success) return invalid(res);
    const { token, name } = parsed.data;
    type Done =
      | { ok: true; invite: InviteLink; userId: string; email: string }
      | { ok: false; reason: RegisterFailure };
    try {
      if (!(await passkeyEnabled(res))) return;
      const done = await withInvite(req, res, token, null, async (invite): Promise<Done> => {
        const checked = await passkeys.verifySignup(parsed.data);
        if (!checked.ok) return checked;
        const { email, displayName, userId, inviteId } = checked.signup;
        if (inviteId !== invite.id) return { ok: false, reason: 'expired' };
        const insert = await userAuth.prepareMember({
          id: userId,
          email,
          displayName,
          password: null,
          emailVerified: invite.email !== null,
        });
        await inviteLinks.redeem(invite.id, email, async (tx) => {
          await insert(tx);
          await checked.save(tx, name);
          return userId;
        });
        return { ok: true, invite, userId, email };
      });
      if (!done) return;
      if (!done.value.ok) {
        const failure = REGISTER_ERRORS[done.value.reason];
        await audit.recordFor(req, {
          action: 'auth.register',
          result: 'failure',
          actor: null,
          detail: `초대 링크 — ${failure.error}`,
        });
        res
          .status(failure.status)
          .json({ success: false, code: failure.code, error: failure.error });
        return;
      }
      const { invite, userId, email } = done.value;
      await recordSignup(req, invite, { userId, email }, `패스키 "${name}"로 가입하고 바로 로그인`);
      const login = await userAuth.completePasskeyLogin(userId);
      res.status(201).json({
        success: true,
        data: {
          tokens: login.tokens,
          email: login.email,
          isAdmin: login.isAdmin,
          isTempPassword: login.isTempPassword,
        },
      });
    } catch (err) {
      fail(res, err);
    }
  });

  return router;
}
