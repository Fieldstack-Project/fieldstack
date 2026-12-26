import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import type {
  DbProvider,
  JwtSessionManagerImpl,
  PasskeyLoginResult,
  TotpServiceImpl,
  UserAuthService,
} from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { AuditLogService } from '../audit/service';
import { log } from '../middleware/logger';
import { requireAuth } from '../middleware/require-auth';
import { requestIp, sendLocked, type AttemptLimiter } from '../security/attempt-limiter';
import type { AuthPolicyService } from '../security/auth-policy';
import { sendLastLoginMethod, type LoginGuard } from '../security/login-guard';
import { hasPasskeyFactor } from '../security/mfa-gate';
import {
  AuthenticationResponseSchema,
  MAX_PASSKEYS_PER_USER,
  PasskeyNameSchema,
  RegistrationResponseSchema,
  type AssertionFailure,
  type PasskeyService,
  type RequestAddress,
} from '../security/passkeys';
import type { PinGrantStore } from '../security/pin-step-up';

// ── /auth/passkey — 패스키 로그인·등록·관리 (5부 F5 ②) ─────────────────────
//
// 등록하거나 지우기 전에는 본인 확인을 다시 받는다 (POST /confirm → 5분 증표, 헤더 X-Identity-Token).
// 패스키는 비밀번호와 2단계 인증을 함께 대신하므로, 잠깐 열린 화면이나 훔친 토큰으로 남의 패스키를 심지 못하게 하려는 것이다.
//   - TOTP를 등록한 사람: 인증 앱 코드 (비밀번호만으로는 안 됨 — 2단계 인증을 비켜 가지 못하게)
//   - 2단계 인증 요구가 켜져 있고 패스키만 있는 사람: 그 패스키
//   - 그 밖: 비밀번호
//   - 이 주소에서 쓸 수 있는 패스키가 있으면 누구나 패스키로도 확인할 수 있다

export const IDENTITY_TOKEN_HEADER = 'x-identity-token';

export interface PasskeyRouterDeps {
  db: DbProvider;
  userAuth: UserAuthService;
  jwtManager: JwtSessionManagerImpl;
  totpService: TotpServiceImpl;
  attempts: AttemptLimiter;
  audit: AuditLogService;
  authPolicy: AuthPolicyService;
  passkeys: PasskeyService;
  identityGrants: PinGrantStore;
  loginGuard: LoginGuard;
}

const LoginVerifyBody = z.object({
  challengeId: z.string().uuid(),
  response: AuthenticationResponseSchema,
});
const RegisterVerifyBody = z.object({
  challengeId: z.string().uuid(),
  response: RegistrationResponseSchema,
  name: PasskeyNameSchema,
});
const RenameBody = z.object({ name: PasskeyNameSchema });
const ConfirmBody = z.union([
  z.object({ password: z.string().min(1) }),
  z.object({ code: z.string().regex(/^\d{6}$/) }),
  LoginVerifyBody,
]);
const PasskeyId = z.string().uuid();

type AddressIssue = Extract<RequestAddress, { ok: false }>['issue'];

const ADDRESS_ERRORS: Record<AddressIssue, string> = {
  insecure:
    '암호화되지 않은 주소(http)라 패스키를 쓸 수 없습니다. https 주소나 서버 컴퓨터의 localhost로 여세요.',
  ip_address:
    'IP 주소로 열어서 패스키를 쓸 수 없습니다. 이름으로 된 주소(https)나 localhost로 여세요.',
  other_address:
    '이 주소에서는 패스키를 쓸 수 없습니다. 관리자가 정한 공개 주소(PUBLIC_URL)로 여세요.',
  host_mismatch:
    '서버가 어느 주소로 열었는지 확인하지 못해 패스키를 쓸 수 없습니다. 프록시 뒤라면 PUBLIC_URL이나 FIELDSTACK_TRUST_PROXY를 설정하세요.',
  invalid: '패스키를 쓸 수 없는 주소입니다.',
};

const ASSERTION_ERRORS: Record<
  AssertionFailure,
  { status: number; code: string; error: string; audit: string }
> = {
  expired: {
    status: 400,
    code: 'PASSKEY_EXPIRED',
    error: '시간이 지났습니다. 다시 시도하세요.',
    audit: '없거나 만료된 요청',
  },
  unknown: {
    status: 401,
    code: 'PASSKEY_UNKNOWN',
    error:
      '이 서버에 등록되지 않은 패스키입니다. 지웠거나 다른 주소에서 등록한 패스키일 수 있습니다.',
    audit: '등록되지 않은 패스키',
  },
  cloned: {
    status: 401,
    code: 'PASSKEY_CLONED',
    error:
      '이 패스키가 복제됐을 수 있어 막았습니다. 다른 방법으로 로그인해 이 패스키를 지우고 새로 등록하세요.',
    audit: '서명 횟수가 늘지 않음 — 복제 의심',
  },
  invalid: {
    status: 401,
    code: 'PASSKEY_INVALID',
    error: '패스키를 확인하지 못했습니다.',
    audit: '서명 확인 실패',
  },
};

export function createPasskeyRouter(deps: PasskeyRouterDeps): Router {
  const router = Router();
  const {
    userAuth,
    totpService,
    attempts,
    audit,
    authPolicy,
    passkeys,
    identityGrants,
    loginGuard,
  } = deps;
  const auth = requireAuth(deps.jwtManager);

  const invalid = (res: Response, error = '요청 값을 확인하세요.') =>
    void res.status(400).json({ success: false, code: 'INVALID_INPUT', error });
  const fail = (res: Response, err: unknown) => {
    log.error('auth', 'passkey request failed', err);
    res
      .status(500)
      .json({ success: false, error: '패스키를 처리하지 못했습니다. 잠시 뒤에 다시 시도하세요.' });
  };

  /** 패스키 로그인이 켜져 있는지. 아니면 답하고 false */
  const enabled = async (res: Response): Promise<boolean> => {
    if ((await authPolicy.get()).passkeyLogin) return true;
    res
      .status(403)
      .json({
        success: false,
        code: 'PASSKEY_LOGIN_DISABLED',
        error: '패스키 로그인이 꺼져 있습니다.',
      });
    return false;
  };

  /** 지금 연 주소. 패스키를 쓸 수 없는 주소면 이유와 함께 답하고 null */
  const usableAddress = async (req: Request, res: Response) => {
    const address = await passkeys.requestAddress(req);
    if (address.ok) return address;
    res.status(400).json({
      success: false,
      code: 'PASSKEY_ADDRESS',
      issue: address.issue,
      error: ADDRESS_ERRORS[address.issue],
    });
    return null;
  };

  /** 이 사용자가 본인 확인에 쓸 수 있는 방법 */
  const confirmMethods = async (userId: string, rpId: string | null) => {
    const policy = await authPolicy.get();
    const totp = await userAuth.hasVerifiedTotp(userId);
    const passkeyOnly =
      !totp && policy.requireMfa && (await hasPasskeyFactor(deps, policy, userId));
    return {
      password: !totp && !passkeyOnly,
      totp,
      passkey: rpId !== null && (await passkeys.hasForRpId(userId, rpId)),
    };
  };

  /** 등록·지우기 앞에서 본인 확인 증표를 확인한다 */
  const identityConfirmed = (req: Request, res: Response): boolean => {
    const { userId, sessionId } = req.auth!;
    if (identityGrants.check(req.get(IDENTITY_TOKEN_HEADER), userId, sessionId)) return true;
    res
      .status(403)
      .json({ success: false, code: 'IDENTITY_REQUIRED', error: '본인 확인을 다시 해 주세요.' });
    return false;
  };

  // ── 로그인 (로그인 전) ─────────────────────────────────────────

  router.post('/login/options', async (req, res) => {
    try {
      if (!(await enabled(res))) return;
      const address = await usableAddress(req, res);
      if (!address) return;
      res.json({ success: true, data: await passkeys.authenticationOptions(address, null) });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/login/verify', async (req, res) => {
    const parsed = LoginVerifyBody.safeParse(req.body);
    if (!parsed.success) return invalid(res);
    const action = 'auth.login.passkey' as const;
    try {
      if (!(await enabled(res))) return;
      type Outcome =
        | { kind: 'session'; userId: string; passkeyName: string; login: PasskeyLoginResult }
        | { kind: 'refused'; userId: string; reason: 'disabled' | 'not_allowed' }
        | { kind: 'rejected'; userId: string | null; reason: AssertionFailure };

      // 시도 제한: 패스키와 IP 기준 (비밀번호 로그인과 따로 셈). 맞는 패스키인데 꺼진 계정이면 세지 않는다
      const outcome = await attempts.run<Outcome>(
        'passkey',
        requestIp(req),
        `credential:${parsed.data.response.id}`,
        async () => {
          const result = await passkeys.verifyAssertion(parsed.data, null);
          if (!result.ok) {
            const value = {
              kind: 'rejected' as const,
              userId: result.userId,
              reason: result.reason,
            };
            return result.reason === 'expired'
              ? { kind: 'neutral', value }
              : { kind: 'failure', value };
          }
          try {
            const login = await userAuth.completePasskeyLogin(result.userId);
            return {
              kind: 'success',
              value: { kind: 'session', userId: result.userId, passkeyName: result.name, login },
            };
          } catch (err) {
            const message = (err as Error).message;
            const reason =
              message === 'Account is disabled'
                ? 'disabled'
                : message === 'Email not allowed'
                  ? 'not_allowed'
                  : null;
            if (!reason) throw err;
            return { kind: 'neutral', value: { kind: 'refused', userId: result.userId, reason } };
          }
        },
      );

      if (outcome.status === 'locked') {
        await audit.recordFor(req, {
          action,
          result: 'failure',
          actor: null,
          detail: '시도 제한으로 잠김',
        });
        return sendLocked(res, outcome.retryAfterSeconds);
      }
      const value = outcome.value;
      if (!value) throw new Error('passkey login: no result');
      const actor = value.userId
        ? { userId: value.userId, email: await userAuth.findUserEmail(value.userId) }
        : null;

      if (value.kind === 'session') {
        const { login } = value;
        log.success('auth', 'passkey login success', { email: login.email });
        await audit.recordFor(req, { action, actor, detail: `패스키 "${value.passkeyName}"` });
        res.json({
          success: true,
          data: {
            type: 'session',
            tokens: login.tokens,
            email: login.email,
            isTempPassword: login.isTempPassword,
            isAdmin: login.isAdmin,
            // 패스키로 들어왔으면 2단계 인증을 이미 거친 것
            mfaSetupRequired: false,
          },
        });
        return;
      }
      if (value.kind === 'refused') {
        const disabled = value.reason === 'disabled';
        await audit.recordFor(req, {
          action,
          result: 'failure',
          actor,
          detail: disabled ? '꺼진(비활성) 계정' : '허용되지 않은 이메일',
        });
        res.status(403).json({
          success: false,
          code: disabled ? 'ACCOUNT_DISABLED' : 'EMAIL_NOT_ALLOWED',
          error: disabled
            ? '꺼진 계정입니다. 관리자에게 문의하세요.'
            : '이 계정은 지금 로그인할 수 없습니다. 관리자에게 문의하세요.',
        });
        return;
      }
      const failure = ASSERTION_ERRORS[value.reason];
      await audit.recordFor(req, { action, result: 'failure', actor, detail: failure.audit });
      if (outcome.status === 'failure' && outcome.lockedForSeconds)
        return sendLocked(res, outcome.lockedForSeconds);
      res.status(failure.status).json({ success: false, code: failure.code, error: failure.error });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── 내 패스키 ────────────────────────────────────────────────

  /** GET /auth/passkey?origin=<지금 연 주소> — 목록, 켜져 있는지, 이 주소에서 쓸 수 있는지, 본인 확인 방법 */
  router.get('/', auth, async (req, res) => {
    try {
      const { userId } = req.auth!;
      const address = await passkeys.originAddress(String(req.query['origin'] ?? ''));
      res.json({
        success: true,
        data: {
          enabled: (await authPolicy.get()).passkeyLogin,
          publicOrigin: passkeys.publicOrigin,
          passkeys: await passkeys.list(userId),
          confirmMethods: await confirmMethods(userId, address.ok ? address.rpId : null),
        },
      });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── 본인 확인 (등록·지우기 전) ──────────────────────────────────

  router.post('/confirm/options', auth, async (req, res) => {
    try {
      const address = await usableAddress(req, res);
      if (!address) return;
      res.json({ success: true, data: await passkeys.authenticationOptions(address, req.auth!) });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/confirm', auth, async (req, res) => {
    const parsed = ConfirmBody.safeParse(req.body);
    if (!parsed.success) return invalid(res);
    const session = req.auth!;
    const { userId } = session;
    const input = parsed.data;
    try {
      const allowed = await confirmMethods(userId, null);
      const method = 'password' in input ? 'password' : 'code' in input ? 'totp' : 'passkey';
      if (method !== 'passkey' && !allowed[method]) {
        res
          .status(403)
          .json({
            success: false,
            code: 'CONFIRM_METHOD',
            error: '이 방법으로는 본인 확인을 할 수 없습니다.',
          });
        return;
      }
      // 시도 제한은 로그인과 같은 장치·같은 대상 (TOTP는 로그인 때와 같은 기록으로 센다)
      const [scope, target] =
        method === 'password'
          ? (['login', `passkey-confirm:${userId}`] as const)
          : method === 'totp'
            ? (['totp', `user:${userId}`] as const)
            : (['passkey', `confirm:${userId}`] as const);
      const outcome = await attempts.run(scope, requestIp(req), target, async () => {
        const ok =
          'password' in input
            ? await userAuth.verifyCurrentPassword(userId, input.password)
            : 'code' in input
              ? await totpService.verifyUserCode(userId, input.code)
              : (await passkeys.verifyAssertion(input, session)).ok;
        return ok ? { kind: 'success', value: true } : { kind: 'failure' };
      });
      if (outcome.status !== 'success') {
        const label = { password: '비밀번호', totp: '인증 앱 코드', passkey: '패스키' }[method];
        await audit.recordFor(req, {
          action: 'passkey.confirm',
          result: 'failure',
          detail: outcome.status === 'locked' ? '시도 제한으로 잠김' : `${label} 틀림`,
        });
        if (outcome.status === 'locked') return sendLocked(res, outcome.retryAfterSeconds);
        if (outcome.status === 'failure' && outcome.lockedForSeconds)
          return sendLocked(res, outcome.lockedForSeconds);
        res
          .status(403)
          .json({ success: false, code: 'CONFIRM_FAILED', error: `${label} 확인에 실패했습니다.` });
        return;
      }
      res.json({ success: true, data: identityGrants.issue(userId, session.sessionId) });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── 등록 ───────────────────────────────────────────────────

  router.post('/register/options', auth, async (req, res) => {
    try {
      const { userId } = req.auth!;
      if (!(await enabled(res))) return;
      const address = await usableAddress(req, res);
      if (!address || !identityConfirmed(req, res)) return;
      if ((await passkeys.list(userId)).length >= MAX_PASSKEYS_PER_USER) {
        res.status(409).json({
          success: false,
          code: 'PASSKEY_LIMIT',
          error: `패스키는 ${MAX_PASSKEYS_PER_USER}개까지 등록할 수 있습니다. 쓰지 않는 것을 지우세요.`,
        });
        return;
      }
      const email = (await userAuth.findUserEmail(userId)) ?? userId;
      res.json({
        success: true,
        data: await passkeys.registrationOptions({ ...req.auth!, email }, address),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/register/verify', auth, async (req, res) => {
    const parsed = RegisterVerifyBody.safeParse(req.body);
    if (!parsed.success) return invalid(res, '패스키 이름(1~60자)과 요청 값을 확인하세요.');
    try {
      if (!(await enabled(res)) || !identityConfirmed(req, res)) return;
      const result = await passkeys.register(req.auth!, parsed.data);
      if (!result.ok) {
        const failure = {
          expired: {
            status: 400,
            code: 'PASSKEY_EXPIRED',
            error: '시간이 지났습니다. 다시 시도하세요.',
          },
          invalid: {
            status: 400,
            code: 'PASSKEY_INVALID',
            error: '패스키를 확인하지 못해 등록하지 않았습니다.',
          },
          exists: { status: 409, code: 'PASSKEY_EXISTS', error: '이미 등록한 패스키입니다.' },
        }[result.reason];
        await audit.recordFor(req, {
          action: 'passkey.register',
          result: 'failure',
          detail: failure.error,
        });
        res
          .status(failure.status)
          .json({ success: false, code: failure.code, error: failure.error });
        return;
      }
      await audit.recordFor(req, {
        action: 'passkey.register',
        detail: `"${result.passkey.name}" (주소 ${result.passkey.rpId})`,
      });
      res.status(201).json({ success: true, data: { passkey: result.passkey } });
    } catch (err) {
      fail(res, err);
    }
  });

  // ── 이름 바꾸기·지우기 ─────────────────────────────────────────

  /** 내 패스키인지 확인. 아니면 404로 답하고 null */
  const ownPasskey = async (req: Request, res: Response) => {
    const id = PasskeyId.safeParse(req.params['id']);
    const found = id.success ? await passkeys.find(req.auth!.userId, id.data) : null;
    if (!found)
      res
        .status(404)
        .json({ success: false, code: 'PASSKEY_NOT_FOUND', error: '없는 패스키입니다.' });
    return found;
  };

  router.patch('/:id', auth, async (req, res) => {
    const parsed = RenameBody.safeParse(req.body);
    if (!parsed.success) return invalid(res, '패스키 이름은 1~60자로 적어 주세요.');
    try {
      const found = await ownPasskey(req, res);
      if (!found) return;
      await passkeys.rename(req.auth!.userId, found.id, parsed.data.name);
      await audit.recordFor(req, {
        action: 'passkey.rename',
        detail: `"${found.name}" → "${parsed.data.name}"`,
      });
      res.json({ success: true });
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/:id', auth, async (req, res) => {
    try {
      const { userId } = req.auth!;
      const found = await ownPasskey(req, res);
      if (!found) return;
      // 막힐 요청에 본인 확인을 묻지 않게 먼저 본다 (지울 때 한 번 더 확인)
      const change = { withoutPasskeyId: found.id };
      if (await loginGuard.locksOut(change)) return sendLastLoginMethod(res);
      if (!identityConfirmed(req, res)) return;
      if (!(await loginGuard.apply(change, () => passkeys.remove(userId, found.id))))
        return sendLastLoginMethod(res);
      await audit.recordFor(req, {
        action: 'passkey.delete',
        detail: `"${found.name}" (주소 ${found.rpId})`,
      });
      res.json({ success: true });
    } catch (err) {
      fail(res, err);
    }
  });

  return router;
}
