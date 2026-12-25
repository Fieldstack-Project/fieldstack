import { Router, type Request } from 'express';
import { z } from 'zod';

import type {
  AdminPinServiceImpl,
  DbProvider,
  JwtSessionManagerImpl,
  TotpServiceImpl,
  UserAuthService,
  WhitelistServiceImpl,
} from '@fieldstack/core' with { "resolution-mode": "import" };

import type { AuditLogService } from '../audit/service';
import { log } from '../middleware/logger';
import { requireAdmin } from '../middleware/require-admin';
import { requireAuth } from '../middleware/require-auth';
import { checkAdminPin, PinInputSchema } from '../security/admin-pin';
import { NewPasswordSchema, rejectWeakPassword } from '../security/password-rules';
import { requestIp, sendLocked, type AttemptLimiter } from '../security/attempt-limiter';

// ── Zod 입력 스키마 ────────────────────────────────────────────

const LoginBody = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const TotpVerifyBody = z.object({
  challengeId: z.string().uuid(),
  code: z.string().regex(/^\d{6}$/, 'OTP must be 6 digits'),
});

const PinVerifyBody = z.object({
  pin: PinInputSchema,
});

const PasswordChangeBody = z.object({
  // 지금 비밀번호 (첫 로그인 강제 변경이면 임시 비밀번호) — 토큰만 훔친 사람이 비밀번호를 바꾸지 못하게
  currentPassword: z.string().min(1),
  newPassword: NewPasswordSchema, // 규칙은 rejectWeakPassword (core validatePassword)
  // 다른 기기(지금 쓰는 세션 말고)의 로그인을 모두 끊을지. 기본 켬 (화면도 켬으로 시작)
  logoutOtherSessions: z.boolean().optional(),
});

const RecoveryIssueBody = z.object({
  userId: z.string().uuid(),
  adminPin: PinInputSchema,
});

const RecoveryConfirmBody = z.object({
  token: z.string().min(1),
  newPassword: NewPasswordSchema, // 규칙은 rejectWeakPassword (core validatePassword)
  // 이 계정의 모든 기기 로그인을 끊을지. 기본 켬 — 남이 비밀번호를 알았을 수 있으므로
  logoutAllSessions: z.boolean().optional(),
});

const RefreshBody = z.object({
  refreshToken: z.string().min(1),
});

// ── 라우터 팩토리 ──────────────────────────────────────────────

export interface AuthRouterDeps {
  userAuth: UserAuthService;
  jwtManager: JwtSessionManagerImpl;
  whitelist: WhitelistServiceImpl;
  adminPin: AdminPinServiceImpl;
  totpService: TotpServiceImpl;
  attempts: AttemptLimiter;
  db: DbProvider;
  audit: AuditLogService;
}

// 로그인 실패로 세는 오류 (그 밖의 오류 — DB 장애 등 — 는 세지 않음)
const LOGIN_FAILURES = new Set(['Email not allowed', 'Invalid credentials']);
const TOTP_FAILURES = new Set(['Invalid or expired challenge', 'Invalid OTP code']);
const RECOVERY_FAILURES: Record<string, string> = {
  'Invalid or expired recovery token': '없는 토큰',
  'Recovery token already used': '이미 쓴 토큰',
  'Recovery token expired': '만료된 토큰',
};

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();
  // whitelist는 userAuth 내부에서 사용되므로 여기서 직접 참조 불필요
  const { userAuth, jwtManager, totpService, attempts, db, audit } = deps;

  /** 로그인 실패 기록: 입력한 이메일과, 그 계정이 있으면 사용자 id */
  const loginFailed = async (req: Request, email: string, detail: string) => {
    const userId = await userAuth.findUserIdByEmail(email).catch(() => null);
    await audit.recordFor(req, { action: 'auth.login', result: 'failure', actor: { userId, email }, detail });
  };
  const auth = requireAuth(jwtManager);
  const adminGuard = requireAdmin(jwtManager, userAuth);

  // POST /auth/login
  // 응답 data.type === 'session' → 즉시 로그인 완료
  // 응답 data.type === 'totp_required' → challengeId를 가지고 /auth/totp/verify 호출 필요
  router.post('/login', async (req, res) => {
    const parsed = LoginBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    const { email, password } = parsed.data;
    try {
      // 시도 제한: 계정(이메일)과 IP 기준. 없는 계정도 똑같이 세서 계정이 있는지 드러나지 않게 한다.
      const outcome = await attempts.run<Awaited<ReturnType<UserAuthService['login']>>>('login', requestIp(req), email, async () => {
        try {
          return { kind: 'success', value: await userAuth.login(email, password) };
        } catch (err) {
          const message = (err as Error).message;
          if (LOGIN_FAILURES.has(message)) return { kind: 'failure' };
          throw err;
        }
      });
      if (outcome.status === 'locked') {
        await loginFailed(req, email, '시도 제한으로 잠김');
        sendLocked(res, outcome.retryAfterSeconds);
        return;
      }
      if (outcome.status !== 'success') {
        log.warn('auth', `login failed`, { email });
        if (outcome.status === 'failure' && outcome.lockedForSeconds) {
          await loginFailed(req, email, '비밀번호 틀림 또는 허용되지 않은 이메일 — 이번 실패로 잠김');
          sendLocked(res, outcome.lockedForSeconds);
          return;
        }
        await loginFailed(req, email, '비밀번호 틀림 또는 허용되지 않은 이메일');
        // 허용 목록에 없는 이메일과 틀린 비밀번호를 같은 문구로 답한다
        res.status(401).json({ success: false, error: 'Invalid credentials' });
        return;
      }
      const result = outcome.value;
      if (result.type === 'session') {
        log.success('auth', `login success`, { email });
        const userId = await userAuth.findUserIdByEmail(email);
        await audit.recordFor(req, { action: 'auth.login', actor: { userId, email }, detail: '비밀번호' });
      } else {
        // 비밀번호는 맞았고 2단계 인증을 기다림 — 끝났을 때(/totp/verify) 남긴다
        log.info('auth', `login → TOTP required`, { email });
      }
      res.json({ success: true, data: result });
    } catch (err) {
      log.warn('auth', `login failed`, { email, reason: (err as Error).message });
      const reason = (err as Error).message === 'Account is disabled' ? '꺼진(비활성) 계정' : '서버 오류';
      await loginFailed(req, email, reason);
      res.status(401).json({ success: false, error: (err as Error).message });
    }
  });

  // POST /auth/totp/verify — TOTP 챌린지 완료 후 세션 발급
  router.post('/totp/verify', async (req, res) => {
    const parsed = TotpVerifyBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    const { challengeId, code } = parsed.data;
    try {
      // 시도 제한: 챌린지의 사용자와 IP 기준 (로그인을 다시 해서 새 챌린지를 받아도 같은 사용자로 센다)
      type ChallengeRow = { user_id: string };
      const [challenge] = await db.query<ChallengeRow>(
        'SELECT user_id FROM totp_challenges WHERE id = $1',
        [challengeId],
      );
      const target = challenge ? `user:${challenge.user_id}` : `challenge:${challengeId}`;
      const totpActor = challenge
        ? { userId: challenge.user_id, email: await userAuth.findUserEmail(challenge.user_id) }
        : null;
      const outcome = await attempts.run<Awaited<ReturnType<UserAuthService['completeTotpLogin']>>>('totp', requestIp(req), target, async () => {
        try {
          return { kind: 'success', value: await userAuth.completeTotpLogin(challengeId, code) };
        } catch (err) {
          if (TOTP_FAILURES.has((err as Error).message)) return { kind: 'failure' };
          throw err;
        }
      });
      if (outcome.status === 'locked') {
        await audit.recordFor(req, { action: 'auth.login', result: 'failure', actor: totpActor, detail: '2단계 인증 — 시도 제한으로 잠김' });
        sendLocked(res, outcome.retryAfterSeconds);
        return;
      }
      if (outcome.status !== 'success') {
        log.warn('auth', `TOTP verify failed`, { challengeId });
        await audit.recordFor(req, {
          action: 'auth.login',
          result: 'failure',
          actor: totpActor,
          detail: challenge ? '2단계 인증 코드 틀림' : '2단계 인증 — 없거나 만료된 요청',
        });
        if (outcome.status === 'failure' && outcome.lockedForSeconds) {
          sendLocked(res, outcome.lockedForSeconds);
          return;
        }
        res.status(401).json({ success: false, error: 'Invalid OTP code' });
        return;
      }
      log.success('auth', `TOTP verified — session issued`, { challengeId });
      await audit.recordFor(req, { action: 'auth.login', actor: totpActor, detail: '비밀번호 + 2단계 인증' });
      res.json({ success: true, data: outcome.value });
    } catch (err) {
      log.warn('auth', `TOTP verify failed`, { challengeId, reason: (err as Error).message });
      res.status(401).json({ success: false, error: (err as Error).message });
    }
  });

  // POST /auth/pin/verify — 관리자 PIN 검증 (세션 불필요, PIN 자체가 인증)
  router.post('/pin/verify', async (req, res) => {
    const parsed = PinVerifyBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    try {
      // 시도 제한: 관리자 PIN을 확인하는 모든 경로가 같은 기록을 쓴다
      if (!(await checkAdminPin(deps, req, res, parsed.data.pin, { status: 401, error: 'Invalid PIN' }))) return;
      res.json({ success: true, data: { verified: true } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // POST /auth/password/change — 비밀번호 변경 (인증 필요, 지금 비밀번호 확인)
  // logoutOtherSessions(기본 true): 지금 쓰는 세션만 남기고 이 계정의 다른 기기 로그인을 모두 끊는다.
  router.post('/password/change', auth, async (req, res) => {
    const parsed = PasswordChangeBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    // 새 비밀번호 규칙 — 지금 비밀번호를 확인하기 전에 본다 (규칙 위반으로 시도 횟수를 쓰지 않게)
    if (await rejectWeakPassword(res, parsed.data.newPassword)) return;

    const { userId, sessionId } = req.auth!;
    const logoutOthers = parsed.data.logoutOtherSessions ?? true;
    try {
      // 지금 비밀번호 확인 — 로그인 시도 제한과 같은 장치 (계정 기준)
      const outcome = await attempts.run('login', requestIp(req), `password-change:${userId}`, async () =>
        (await userAuth.verifyCurrentPassword(userId, parsed.data.currentPassword))
          ? { kind: 'success', value: true }
          : { kind: 'failure' },
      );
      if (outcome.status !== 'success') {
        await audit.recordFor(req, {
          action: 'account.password.change',
          result: 'failure',
          detail: outcome.status === 'locked' ? '시도 제한으로 잠김' : '지금 비밀번호 틀림',
        });
        if (outcome.status === 'locked') {
          sendLocked(res, outcome.retryAfterSeconds);
          return;
        }
        if (outcome.status === 'failure' && outcome.lockedForSeconds) {
          sendLocked(res, outcome.lockedForSeconds);
          return;
        }
        res.status(403).json({ success: false, code: 'WRONG_PASSWORD', error: '지금 비밀번호가 올바르지 않습니다.' });
        return;
      }

      await userAuth.changePassword(userId, parsed.data.newPassword);
      const revoked = logoutOthers ? await jwtManager.revokeUserSessions(userId, sessionId) : 0;
      await audit.recordFor(req, {
        action: 'account.password.change',
        detail: logoutOthers ? `다른 기기 로그아웃 켬 (${revoked}개 끊음)` : '다른 기기 로그아웃 끔',
      });
      if (revoked > 0) {
        await audit.recordFor(req, {
          action: 'account.sessions.revoke',
          target: await audit.userTarget(userId),
          detail: `비밀번호 변경 — 지금 기기만 남기고 ${revoked}개 끊음`,
        });
      }
      log.info('auth', 'password changed', { userId, revokedSessions: revoked });
      res.json({ success: true, data: { changed: true, revokedSessions: revoked } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // POST /auth/password/recovery/issue — 관리자가 복구 토큰 발급
  // 관리자 로그인(관리자 권한) + 관리자 PIN 둘 다 필요하다. PIN 하나만 새어도 남의 계정 복구 토큰을 받지 못하게.
  // (관리 화면은 같은 일을 하는 POST /admin/users/:id/invite 를 쓰고, 그쪽도 PIN을 받는다)
  router.post('/password/recovery/issue', adminGuard, async (req, res) => {
    const parsed = RecoveryIssueBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    try {
      const pinOk = await checkAdminPin(deps, req, res, parsed.data.adminPin, {
        status: 401,
        error: 'Invalid admin PIN',
      });
      if (!pinOk) return;
      const result = await userAuth.issueRecoveryToken(parsed.data.userId);
      await audit.recordFor(req, {
        action: 'account.recovery.issue',
        target: await audit.userTarget(parsed.data.userId),
        detail: '30분 유효',
      });
      res.json({ success: true, data: result });
    } catch (err) {
      await audit.recordFor(req, {
        action: 'account.recovery.issue',
        result: 'failure',
        target: `user:${parsed.data.userId}`,
        detail: '발급 실패 (없는 사용자 등)',
      });
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // POST /auth/password/recovery/confirm — 복구 토큰으로 비밀번호 재설정
  router.post('/password/recovery/confirm', async (req, res) => {
    const parsed = RecoveryConfirmBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    // 새 비밀번호 규칙 — 토큰을 쓰기 전에 본다 (규칙에 안 맞아 거절돼도 토큰은 그대로 다시 쓸 수 있게)
    if (await rejectWeakPassword(res, parsed.data.newPassword)) return;

    const logoutAll = parsed.data.logoutAllSessions ?? true;
    let userId: string;
    try {
      userId = await userAuth.consumeRecoveryToken(parsed.data.token, parsed.data.newPassword);
    } catch (err) {
      const message = (err as Error).message;
      await audit.recordFor(req, {
        action: 'account.recovery.use',
        result: 'failure',
        actor: null,
        detail: RECOVERY_FAILURES[message] ?? '서버 오류',
      });
      res.status(400).json({ success: false, error: message });
      return;
    }

    try {
      // 로그인 전 화면이라 남길 "지금 세션"이 없다 → 켜면 이 계정의 모든 세션을 끊고 새로 로그인하게 한다
      const revoked = logoutAll ? await jwtManager.revokeUserSessions(userId) : 0;
      const actor = { userId, email: await userAuth.findUserEmail(userId) };
      await audit.recordFor(req, {
        action: 'account.recovery.use',
        actor,
        detail: logoutAll ? `모든 기기 로그아웃 켬 (${revoked}개 끊음)` : '모든 기기 로그아웃 끔',
      });
      if (revoked > 0) {
        await audit.recordFor(req, {
          action: 'account.sessions.revoke',
          actor,
          target: await audit.userTarget(userId),
          detail: `복구 토큰으로 비밀번호 재설정 — 모든 기기 ${revoked}개 끊음`,
        });
      }
      res.json({ success: true, data: { reset: true, revokedSessions: revoked } });
    } catch (err) {
      // 비밀번호는 이미 바뀜 — 세션 끊기가 실패했으면 알린다
      log.error('auth', 'recovery: revoking sessions failed', err);
      res.status(500).json({ success: false, error: '비밀번호는 바뀌었지만 다른 기기 로그아웃에 실패했습니다. 다시 로그인한 뒤 비밀번호를 한 번 더 바꾸세요.' });
    }
  });

  // POST /auth/refresh — 리프레시 토큰 회전
  router.post('/refresh', async (req, res) => {
    const parsed = RefreshBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    try {
      const tokens = await jwtManager.rotateRefreshToken(parsed.data.refreshToken);
      log.info('auth', `token refreshed`);
      res.json({ success: true, data: tokens });
    } catch (err) {
      log.warn('auth', `token refresh failed`, { reason: (err as Error).message });
      res.status(401).json({ success: false, error: (err as Error).message });
    }
  });

  // POST /auth/logout — 세션 폐기 (인증 필요)
  router.post('/logout', auth, async (req, res) => {
    try {
      await jwtManager.revokeSession(req.auth!.sessionId);
      log.info('auth', `logout`, { userId: req.auth!.userId });
      await audit.recordFor(req, { action: 'auth.logout' });
      res.json({ success: true, data: { loggedOut: true } });
    } catch (err) {
      log.error('auth', `logout failed`, err);
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // POST /auth/totp/enroll — TOTP 등록 시작 (인증 필요)
  router.post('/totp/enroll', auth, async (req, res) => {
    try {
      const session = await totpService.startEnrollment(req.auth!.userId);
      res.json({ success: true, data: session });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // POST /auth/totp/confirm — TOTP 등록 확인 (인증 필요)
  router.post('/totp/confirm', auth, async (req, res) => {
    const parsed = z.object({ code: z.string().regex(/^\d{6}$/) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    try {
      const ok = await totpService.confirmEnrollment(req.auth!.userId, parsed.data.code);
      if (!ok) {
        await audit.recordFor(req, { action: 'account.totp.enable', result: 'failure', detail: '확인 코드 틀림' });
        res.status(400).json({ success: false, error: 'Invalid OTP code' });
        return;
      }
      await audit.recordFor(req, { action: 'account.totp.enable' });
      res.json({ success: true, data: { enrolled: true } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  return router;
}
