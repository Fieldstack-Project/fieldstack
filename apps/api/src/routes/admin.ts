import { Router, type RequestHandler } from 'express';
import { z } from 'zod';

import { requireAdmin } from '../middleware/require-admin';
import { getSettingSources } from '../config/settings';
import { log } from '../middleware/logger';
import { resolveModulesDir } from '../modules-dir';
import { checkAdminPin, findEasyNewPin, NewPinSchema, PinInputSchema } from '../security/admin-pin';
import {
  AuthPolicyPatchSchema,
  describePolicyChange,
  loginMethods,
  MFA_SELF_REQUIRED_MESSAGE,
  OIDC_PROVIDER_LOCKOUT_MESSAGE,
  OIDC_SITE_LOCKOUT_MESSAGE,
  OIDC_PRIVATE_HTTP_LOCKOUT_MESSAGE,
  OidcSecretSchema,
  PASSKEY_SITE_LOCKOUT_MESSAGE,
  samePasskeySite,
  savedPasskeySite,
} from '../security/auth-policy';
import { sendLastLoginMethod } from '../security/login-guard';
import { hasSecondFactor } from '../security/mfa-gate';
import { PIN_TOKEN_HEADER, pinStepUp, requirePinStepUp, sendGrantHeaders } from '../security/pin-step-up';
import { clearConfig, clearInstalled, getInstallState } from '../setup/mode';
import { dropAllTables, PARTIAL_RESET_TABLES } from '../setup/reset-tables';
import { tunnelManager } from '../tunnel/cloudflare-tunnel';
import type { AppServices } from '../app';
import type { RuntimeInfoSource } from '../system-status';
import { createAdminAuditRouter } from './admin-audit';
import { createAdminBackupRouter } from './admin-backup';
import { createAdminInvitesRouter } from './admin-invites';
import { createAdminStorageRouter } from './admin-storage';
import { createAdminSystemRouter } from './admin-system';
import { SignupEmailSchema } from './invites';

/** 관리자 API가 서버 모드를 바꿔야 할 때 부르는 곳 (runtime.ts가 넣어 줌) */
export interface AdminHooks {
  /** 완전 초기화 뒤: 같은 프로세스에서 설치 모드로 돌아간다 */
  onFactoryReset?: () => void | Promise<void>;
  /** 모듈 폴더 (완전 초기화 때 모듈 표 이름을 찾는 곳, 기본: resolveModulesDir()) */
  modulesDir?: string;
  /** 관리 상태 화면에 쓰는 런타임 정보 (없으면 기본값으로 만듦 — 앱만 만드는 시험용) */
  systemInfo?: RuntimeInfoSource;
}

const WRONG_PIN = { status: 403, error: 'PIN이 올바르지 않습니다.' };

// ── 입력 스키마 ───────────────────────────────────────────────

/** 본문 PIN은 이제 고르기 — PIN 확인 증표(X-Admin-Pin-Token)가 있으면 없어도 된다 (security/pin-step-up.ts) */
const ResetBody = z.object({
  pin: PinInputSchema.optional(),
});

const VerifyPinBody = z.object({
  pin: PinInputSchema,
});

const SetupPinBody = z.object({
  newPin: NewPinSchema,
});

const ChangePinBody = z.object({
  currentPin: PinInputSchema,
  newPin: NewPinSchema,
});

const CreateUserBody = z.object({
  // 스스로 가입할 때와 같게 소문자로 저장한다
  email: SignupEmailSchema,
  isAdmin: z.boolean().optional(),
});

const PatchUserBody = z
  .object({
    isActive: z.boolean().optional(),
    isAdmin: z.boolean().optional(),
  })
  .refine((d) => d.isActive !== undefined || d.isAdmin !== undefined, {
    message: 'At least one of isActive or isAdmin is required',
  });

const DeleteUserBody = z.object({
  pin: PinInputSchema.optional(),
});

/** 비밀번호 설정 토큰 재발급 — 있는 계정의 비밀번호를 새로 정할 수 있게 되므로 PIN 확인이 필요하다 */
const ReissueBody = z.object({
  pin: PinInputSchema.optional(),
});

const UuidParam = z.string().uuid();

// ── 라우터 팩토리 ──────────────────────────────────────────────

export function createAdminRouter(services: AppServices, hooks: AdminHooks = {}): Router {
  const router = Router();
  // 관리자 API는 모두 로그인 + DB의 관리자 표시를 확인한다 (초기화·사용자 삭제는 PIN도 확인).
  const adminGuard = requireAdmin(services.jwtManager, services.userAuth);
  // 중요한 동작: 관리자 + PIN 확인(5분짜리 증표 또는 본문 pin). 들어갈 때는 PIN을 묻지 않는다 (결정 #2 바뀜 줄)
  const pinGuard = requirePinStepUp(services);
  const { audit, pinGrants, passkeys, oidc, loginGuard } = services;

  // ── 서버 설정 출처 ─────────────────────────────────────────

  /**
   * GET /admin/settings/sources — 웹에서 바꿀 수 없는 서버 설정과 출처
   * (env: 환경변수, file: 설정 파일, default: 기본값). 비밀값은 가린다.
   */
  router.get('/settings/sources', adminGuard, (_req, res) => {
    res.json({ success: true, data: { settings: getSettingSources() } });
  });

  // ── 관리 상태 화면·외부 API 연동 (admin-system.ts) ─────────────
  router.use(createAdminSystemRouter(services, adminGuard, hooks.systemInfo));
  // ── 저장소 (로컬·NAS·S3, 옮기기 작업 — admin-storage.ts) ─────────
  router.use(createAdminStorageRouter(services, adminGuard));
  // ── 백업·복원 (admin-backup.ts) ───────────────────────────────
  router.use(createAdminBackupRouter(services, adminGuard));
  // ── 초대 링크 (admin-invites.ts) ─────────────────────────────
  router.use(createAdminInvitesRouter(services, adminGuard));
  // ── 감사 로그 (admin-audit.ts) ───────────────────────────────
  router.use(createAdminAuditRouter(services, adminGuard));

  // ── 사용자 관리 ─────────────────────────────────────────────

  /** GET /admin/users — 사용자 목록 */
  router.get('/users', adminGuard, async (_req, res) => {
    try {
      const users = await services.userAuth.listUsers();
      res.json({ success: true, data: { users } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /admin/users — 관리자가 직접 사용자 만들기 + 비밀번호 설정 토큰(30분, 한 번) 발급
   * (받은 사람이 스스로 가입하는 초대 링크는 POST /admin/invite-links)
   *
   * 응답의 `passwordToken`은 1회만 표시한다.
   * 사용자는 ForgotPasswordView 토큰 경로로 비밀번호를 직접 설정한다.
   */
  router.post('/users', adminGuard, async (req, res) => {
    const parsed = CreateUserBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    const { email, isAdmin = false } = parsed.data;

    try {
      // 관리자 계정을 만드는 것은 관리자 권한을 주는 것과 같다 → PIN 확인
      if (isAdmin && !(await pinStepUp(services, req, res))) return;
      if (await services.userAuth.emailTaken(email)) {
        res.status(409).json({ success: false, error: '이미 존재하는 이메일입니다.' });
        return;
      }

      const { userId, passwordToken } = await services.userAuth.createUserWithPasswordToken(email, isAdmin);
      await audit.recordFor(req, {
        action: 'admin.user.create',
        target: `user:${userId} ${email}`,
        detail: `${isAdmin ? '관리자' : '일반 사용자'}, 비밀번호 설정 토큰 발급(30분)`,
      });

      res.json({
        success: true,
        data: { userId, email, passwordToken, expiresInMinutes: 30 },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** PATCH /admin/users/:id — 활성/관리자 토글 */
  router.patch('/users/:id', adminGuard, async (req, res) => {
    const idParse = UuidParam.safeParse(req.params['id']);
    if (!idParse.success) {
      res.status(400).json({ success: false, error: 'Invalid user id' });
      return;
    }
    const parsed = PatchUserBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    const targetId = idParse.data;
    const requesterId = req.auth!.userId;
    const { isActive, isAdmin } = parsed.data;

    try {
      // 자기 자신 보호 — 강등/비활성으로 락아웃되는 사고 방지
      if (targetId === requesterId) {
        if (isActive === false) {
          res.status(400).json({ success: false, error: '본인 계정은 비활성화할 수 없습니다.' });
          return;
        }
        if (isAdmin === false) {
          res.status(400).json({ success: false, error: '본인의 관리자 권한은 해제할 수 없습니다.' });
          return;
        }
      }

      // 마지막 활성 관리자 보호 — 대상이 "활성 관리자"일 때만 활성 관리자 수가 줄어든다.
      // 비활성 관리자는 활성 관리자 수(countAdmins)에 들어 있지 않으므로 내리거나 끄더라도 막지 않는다.
      if (isAdmin === false || isActive === false) {
        const adminCount = await services.userAuth.countAdmins();
        const targetIsActiveAdmin = await services.userAuth.isUserActiveAdmin(targetId);
        if (targetIsActiveAdmin && adminCount <= 1) {
          res.status(400).json({
            success: false,
            error: '마지막 관리자는 강등하거나 비활성화할 수 없습니다.',
          });
          return;
        }
      }

      // 잠김 방지 — 비밀번호 로그인이 꺼져 있으면 패스키를 가진 활성 관리자가 남아 있어야 한다
      const losesAdmin = isAdmin === false || isActive === false;
      const change = losesAdmin ? { withoutUserId: targetId } : {};
      if (losesAdmin && (await loginGuard.locksOut(change))) return sendLastLoginMethod(res);

      // 관리자 권한 바꾸기 → PIN 확인 (켜기·끄기만 하는 요청은 PIN 없이). 위 검사에 걸릴 요청에는 PIN을 묻지 않는다
      if (isAdmin !== undefined && !(await pinStepUp(services, req, res))) return;

      const target = await audit.userTarget(targetId);
      const applied = await loginGuard.apply(change, async () => {
        if (isActive !== undefined) await services.userAuth.setUserActive(targetId, isActive);
        if (isAdmin !== undefined) await services.userAuth.setUserAdmin(targetId, isAdmin);
      });
      if (!applied) return sendLastLoginMethod(res);
      if (isActive !== undefined) {
        // 비활성으로 바꾸면 그 사용자의 로그인(모든 기기)을 바로 끊는다.
        // 세션 확인·리프레시도 is_active를 보므로, 이 줄이 실패해도 비활성 계정은 통하지 않는다.
        const revoked = isActive ? 0 : await services.jwtManager.revokeUserSessions(targetId);
        if (!isActive) pinGrants.revokeUser(targetId);
        await audit.recordFor(req, {
          action: 'admin.user.active',
          target,
          detail: isActive ? '켬' : `끔 (로그인 ${revoked}개 끊음)`,
        });
        if (revoked > 0) {
          await audit.recordFor(req, {
            action: 'account.sessions.revoke',
            target,
            detail: `관리자가 비활성으로 바꿈 — 모든 기기 ${revoked}개 끊음`,
          });
        }
      }
      if (isAdmin !== undefined) {
        if (!isAdmin) pinGrants.revokeUser(targetId);
        await audit.recordFor(req, { action: 'admin.user.role', target, detail: isAdmin ? '관리자로' : '일반 사용자로' });
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /admin/users/:id/password-token — 비밀번호 설정 토큰 재발급 (PIN 재확인 필수) */
  router.post('/users/:id/password-token', adminGuard, async (req, res) => {
    const idParse = UuidParam.safeParse(req.params['id']);
    if (!idParse.success) {
      res.status(400).json({ success: false, error: 'Invalid user id' });
      return;
    }
    const parsed = ReissueBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    try {
      if (!(await pinStepUp(services, req, res))) return;
      const { adminToken } = await services.userAuth.issueRecoveryToken(idParse.data);
      await audit.recordFor(req, { action: 'admin.user.invite', target: await audit.userTarget(idParse.data), detail: '30분 유효' });
      res.json({ success: true, data: { passwordToken: adminToken, expiresInMinutes: 30 } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * DELETE /admin/users/:id/passkeys — 그 사용자의 패스키를 모두 지우고 로그인(모든 기기)도 끊는다 (PIN 확인).
   * 기기를 잃어버렸거나, 2단계 인증이 패스키뿐인데 쓸 수 없게 된 사용자를 도울 때. 본인 것은 개인 설정에서 (본인 확인).
   */
  router.delete('/users/:id/passkeys', adminGuard, async (req, res) => {
    const idParse = UuidParam.safeParse(req.params['id']);
    if (!idParse.success) {
      res.status(400).json({ success: false, error: 'Invalid user id' });
      return;
    }
    const targetId = idParse.data;
    try {
      if (targetId === req.auth!.userId) {
        res.status(400).json({ success: false, error: '본인 패스키는 개인 설정에서 지우세요.' });
        return;
      }
      const change = { withoutPasskeysOf: targetId };
      if (await loginGuard.locksOut(change)) return sendLastLoginMethod(res);
      if (!(await pinStepUp(services, req, res))) return;

      let removed = 0;
      const applied = await loginGuard.apply(change, async () => {
        removed = await passkeys.removeAll(targetId);
      });
      if (!applied) return sendLastLoginMethod(res);
      const revoked = await services.jwtManager.revokeUserSessions(targetId);
      pinGrants.revokeUser(targetId);
      await audit.recordFor(req, {
        action: 'admin.user.passkeys_reset',
        target: await audit.userTarget(targetId),
        detail: `패스키 ${removed}개 지움, 로그인 ${revoked}개 끊음`,
      });
      res.json({ success: true, data: { removed, revokedSessions: revoked } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * DELETE /admin/users/:id/oidc — 그 사용자의 싱글 사인온 연결을 지우고 로그인(모든 기기)도 끊는다 (PIN 확인).
   * 공급자 계정이 바뀌었거나 남에게 넘어갔을 때. 본인 것은 개인 설정에서 (본인 확인).
   */
  router.delete('/users/:id/oidc', adminGuard, async (req, res) => {
    const idParse = UuidParam.safeParse(req.params['id']);
    if (!idParse.success) {
      res.status(400).json({ success: false, error: 'Invalid user id' });
      return;
    }
    const targetId = idParse.data;
    try {
      if (targetId === req.auth!.userId) {
        res.status(400).json({ success: false, error: '본인 연결은 개인 설정에서 해제하세요.' });
        return;
      }
      const change = { withoutOidcOf: targetId };
      if (await loginGuard.locksOut(change)) return sendLastLoginMethod(res);
      if (!(await pinStepUp(services, req, res))) return;

      let removed = 0;
      const applied = await loginGuard.apply(change, async () => {
        removed = await oidc.unlink(targetId);
      });
      if (!applied) return sendLastLoginMethod(res);
      const revoked = await services.jwtManager.revokeUserSessions(targetId);
      pinGrants.revokeUser(targetId);
      await audit.recordFor(req, {
        action: 'admin.user.oidc_reset',
        target: await audit.userTarget(targetId),
        detail: `싱글 사인온 연결 ${removed}개 지움, 로그인 ${revoked}개 끊음`,
      });
      res.json({ success: true, data: { removed, revokedSessions: revoked } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** DELETE /admin/users/:id — 사용자 삭제 (PIN 재확인 필수) */
  router.delete('/users/:id', adminGuard, async (req, res) => {
    const idParse = UuidParam.safeParse(req.params['id']);
    if (!idParse.success) {
      res.status(400).json({ success: false, error: 'Invalid user id' });
      return;
    }
    const parsed = DeleteUserBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    const targetId = idParse.data;
    const requesterId = req.auth!.userId;

    try {
      if (targetId === requesterId) {
        res.status(400).json({ success: false, error: '본인 계정은 삭제할 수 없습니다.' });
        return;
      }

      // 활성 관리자를 지울 때만 마지막 관리자 검사 (비활성 관리자는 활성 관리자 수에 없음)
      const targetIsActiveAdmin = await services.userAuth.isUserActiveAdmin(targetId);
      if (targetIsActiveAdmin) {
        const adminCount = await services.userAuth.countAdmins();
        if (adminCount <= 1) {
          res.status(400).json({
            success: false,
            error: '마지막 관리자는 삭제할 수 없습니다.',
          });
          return;
        }
      }

      const change = { withoutUserId: targetId };
      if (await loginGuard.locksOut(change)) return sendLastLoginMethod(res);
      if (!(await pinStepUp(services, req, res))) return;

      const deletedTarget = await audit.userTarget(targetId);
      if (!(await loginGuard.apply(change, () => services.userAuth.deleteUser(targetId)))) return sendLastLoginMethod(res);
      pinGrants.revokeUser(targetId);
      await audit.recordFor(req, { action: 'admin.user.delete', target: deletedTarget });
      // 알림함·알림 설정도 함께 지운다 (user_id 에 FK 가 없어 저절로 안 지워짐)
      await services.notifications.safe('remove-user', () => services.notifications.removeUser(targetId));
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /admin/change-pin — 관리자 PIN 변경
   *
   * 현재 PIN 검증(시도 제한) 후 새 PIN(숫자 4~6자리)으로 교체한다.
   * 1111·1234 같은 쉬운 새 PIN은 현재 PIN을 확인하기 전에 거절한다 (시도 횟수를 쓰지 않게).
   */
  router.post('/change-pin', adminGuard, async (req, res) => {
    const parsed = ChangePinBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    try {
      const easy = await findEasyNewPin(parsed.data.newPin);
      if (easy) {
        res.status(400).json({ success: false, code: 'EASY_PIN', error: easy });
        return;
      }
      if (!(await checkAdminPin(services, req, res, parsed.data.currentPin, { status: 403, error: '현재 PIN이 올바르지 않습니다.' }))) return;
      await services.adminPin.setPin(parsed.data.newPin);
      // 예전 PIN으로 받은 증표는 모두 지우고, 방금 PIN을 확인한 이 세션에만 새로 준다
      pinGrants.revokeAll();
      sendGrantHeaders(res, pinGrants.issue(req.auth!.userId, req.auth!.sessionId));
      log.info('admin', 'admin PIN changed');
      await audit.recordFor(req, { action: 'admin.pin.change' });
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── 관리자 PIN 확인 증표 (5분, security/pin-step-up.ts) ─────────────

  /** GET /admin/pin/status — PIN을 정해 두었는지, 이 세션의 증표가 살아 있는지 (헤더 X-Admin-Pin-Token) */
  router.get('/pin/status', adminGuard, async (req, res) => {
    try {
      const grant = pinGrants.check(req.get(PIN_TOKEN_HEADER), req.auth!.userId, req.auth!.sessionId);
      res.json({
        success: true,
        data: {
          pinSet: await services.adminPin.hasPin(),
          verified: Boolean(grant),
          expiresAt: grant?.expiresAt ?? null,
          ttlSeconds: Math.round(pinGrants.ttlMs / 1000),
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /admin/pin/verify (예전 이름 /admin/verify-pin) — PIN을 확인하고, 맞으면 5분짜리 증표를 준다.
   * 증표는 이 사용자·이 로그인 세션에서만 통한다. 화면은 받은 증표를 메모리에만 두고 중요한 요청에 헤더로 붙인다.
   */
  const verifyPin: RequestHandler = async (req, res) => {
    const parsed = VerifyPinBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    try {
      if (!(await checkAdminPin(services, req, res, parsed.data.pin, { ...WRONG_PIN, code: 'PIN_INVALID' }))) return;
      const grant = pinGrants.issue(req.auth!.userId, req.auth!.sessionId);
      sendGrantHeaders(res, grant);
      res.json({ success: true, data: { verified: true, token: grant.token, expiresAt: grant.expiresAt } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  };
  router.post('/pin/verify', adminGuard, verifyPin);
  router.post('/verify-pin', adminGuard, verifyPin);

  /**
   * POST /admin/pin/setup — PIN이 없을 때만 새로 정한다 (서버 셸의 관리자 재설정 명령으로 PIN을 지운 뒤).
   * 이미 PIN이 있으면 409 — 바꾸기는 /admin/change-pin (지금 PIN 필요).
   */
  router.post('/pin/setup', adminGuard, async (req, res) => {
    const parsed = SetupPinBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }
    try {
      const easy = await findEasyNewPin(parsed.data.newPin);
      if (easy) {
        res.status(400).json({ success: false, code: 'EASY_PIN', error: easy });
        return;
      }
      if (await services.adminPin.hasPin()) {
        res.status(409).json({ success: false, code: 'PIN_ALREADY_SET', error: '이미 PIN이 있습니다. 보안 탭에서 바꾸세요.' });
        return;
      }
      await services.adminPin.setPin(parsed.data.newPin);
      pinGrants.revokeAll();
      const grant = pinGrants.issue(req.auth!.userId, req.auth!.sessionId);
      sendGrantHeaders(res, grant);
      await audit.recordFor(req, { action: 'admin.pin.setup' });
      res.json({ success: true, data: { verified: true, token: grant.token, expiresAt: grant.expiresAt } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── 보안 탭: 가입·로그인 방식 (5부 F5 ①, 결정 #28) ───────────────────

  const securityOverview = async (userId: string) => {
    const policy = await services.authPolicy.get();
    const active = (await services.userAuth.listUsers()).filter((u) => u.isActive);
    const withPasskey = new Set(await passkeys.holderIds({ adminsOnly: false }));
    const withOidc = new Set(await oidc.linkedIds(policy, { adminsOnly: false }));
    return {
      policy,
      methods: loginMethods(policy, await loginGuard.facts(policy)),
      // 보안 탭의 주소 칸을 비웠을 때 쓰는 값 (APP_URL·ALLOWED_ORIGINS 가운데 패스키에 쓸 수 있는 주소)
      passkeyDefaultOrigins: passkeys.defaultOrigins,
      passkeyCounts: await passkeys.countByRpId(),
      selfPasskey: await passkeys.hasUsable(userId),
      // 비밀번호 로그인을 끄면 들어올 수 없게 되는 활성 사용자 수 — 남는 방법이 패스키뿐·싱글 사인온뿐·둘 다일 때
      usersWithoutPasskey: active.filter((u) => !withPasskey.has(u.id)).length,
      usersWithoutOidc: active.filter((u) => !withOidc.has(u.id)).length,
      usersWithoutEither: active.filter((u) => !withPasskey.has(u.id) && !withOidc.has(u.id)).length,
      oidc: {
        // 시크릿은 있는지만 알린다 (unreadable: 암호화 키가 달라 풀지 못함 → 다시 넣어야 함)
        secret: await oidc.secretState(),
        // 지금 설정으로 공급자에서 로그인에 성공한 적이 있는지 (잠김 방지가 이 값을 봄)
        proven: await oidc.proven(policy),
        linkedUsers: withOidc.size,
        selfLinked: withOidc.has(userId),
        // 저장한 공급자가 내부망 http를 쓰는지 — 허용이 꺼져 있으면 단추를 숨긴 이유로 알린다
        usesPrivateHttp: await oidc.usesPrivateHttp(policy),
        // "허용된 오리진"을 비웠을 때 돌아올 주소로 쓰는 값
        defaultOrigins: oidc.serverUrls,
      },
      // 메일 보내기(SMTP)가 아직 없어 스스로 가입하면 메일 확인 없이 바로 만들어진다
      emailVerificationAvailable: false,
      // 2단계 인증 요구를 켜려면 켜는 관리자 본인이 먼저 TOTP나 패스키를 등록해야 한다
      selfTotpEnabled: await services.userAuth.hasVerifiedTotp(userId),
    };
  };

  /** GET /admin/security — 보안 탭 값 */
  router.get('/security', adminGuard, async (req, res) => {
    try {
      res.json({ success: true, data: await securityOverview(req.auth!.userId) });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * PUT /admin/security — 보안 탭 저장 (관리자 + PIN 확인)
   * - 마지막 로그인 방법은 끌 수 없다 (LAST_LOGIN_METHOD)
   * - 패스키 주소(RP ID·허용된 오리진)는 틀린 칸마다 이유를 알린다 (INVALID_PASSKEY_SITE).
   *   바꾸면 아무 관리자도 로그인할 수 없게 되는 주소는 저장하지 않는다 (PASSKEY_SITE_LOCKOUT)
   * - 2단계 인증 요구는 켜는 관리자 본인이 TOTP나 패스키를 등록했을 때만 켤 수 있다 (MFA_SELF_REQUIRED).
   *   요구가 켜진 채로 본인의 2단계 인증이 없어지는 변경(패스키 로그인 끄기, 싱글 사인온 인정 끄기 등)도 막는다
   * - 싱글 사인온 공급자는 칸마다 이유를 알리고(INVALID_OIDC), 켜거나 바꿀 때 공급자에 실제로 물어본다
   *   (OIDC_DISCOVERY_FAILED). 네 칸을 모두 비우고 끄면 시크릿까지 지운다. 시크릿은 받기만 한다
   * - 내부망 http 공급자 허용: 싱글 사인온만 남은 서버에서 그 공급자가 내부망 http면 끌 수 없다 (OIDC_PRIVATE_HTTP_LOCKOUT)
   */
  router.put('/security', adminGuard, async (req, res) => {
    const parsed = AuthPolicyPatchSchema.safeParse(req.body ?? {});
    const secretInput = OidcSecretSchema.safeParse(req.body ?? {});
    if (!parsed.success || !secretInput.success) {
      res.status(400).json({ success: false, code: 'INVALID_INPUT', error: '보안 설정 값을 확인하세요.' });
      return;
    }
    try {
      const before = await services.authPolicy.get();
      const merged = await services.authPolicy.preview(parsed.data);
      // 값 검사를 PIN보다 먼저 — 막힐 요청에 PIN을 묻지 않게
      const { checkOidcForm, checkPasskeySite, isOidcFormEmpty } = await import('@fieldstack/core');
      const site = checkPasskeySite(savedPasskeySite(merged));
      if (!site.ok) {
        res.status(400).json({
          success: false,
          code: 'INVALID_PASSKEY_SITE',
          error: '패스키 주소(Relying Party ID·허용된 오리진)를 확인하세요.',
          issues: site.issues,
        });
        return;
      }
      const next = { ...merged, passkeyRpId: site.site.rpId, passkeyOrigins: site.site.origins };
      const siteChanged = !samePasskeySite(before, next);

      // 싱글 사인온 칸 — 건드렸을 때만 본다 (다른 설정을 저장하는데 공급자 탓으로 막히지 않게)
      const secretState = await oidc.secretState();
      let newSecret =
        secretInput.data !== null && (await oidc.secretDiffers(secretInput.data)) ? secretInput.data : null;
      const formOf = (p: typeof next) => ({
        displayName: p.oidcDisplayName,
        issuer: p.oidcIssuer,
        discoveryUrl: p.oidcDiscoveryUrl,
        clientId: p.oidcClientId,
      });
      const enabling = next.oidcLogin && !before.oidcLogin;
      const formTouched = JSON.stringify(formOf(before)) !== JSON.stringify(formOf(next));
      let clearSecret = false;
      if (enabling || formTouched || newSecret !== null) {
        const form = checkOidcForm(formOf(next), {
          enabled: next.oidcLogin,
          hasSecret: newSecret !== null || secretState === 'ok',
          allowPrivateHttp: next.oidcAllowPrivateHttp,
        });
        if (!form.ok) {
          res.status(400).json({
            success: false,
            code: 'INVALID_OIDC',
            error: '싱글 사인온 공급자 설정을 확인하세요.',
            issues: form.issues,
          });
          return;
        }
        next.oidcDisplayName = form.form.displayName;
        next.oidcIssuer = form.form.issuer;
        next.oidcDiscoveryUrl = form.form.discoveryUrl;
        next.oidcClientId = form.form.clientId;
        if (isOidcFormEmpty(form.form)) {
          newSecret = null;
          clearSecret = secretState !== 'none';
        }
      }
      const secretChanged = newSecret !== null || clearSecret;
      const providerChanged = () =>
        secretChanged ||
        before.oidcIssuer !== next.oidcIssuer ||
        before.oidcDiscoveryUrl !== next.oidcDiscoveryUrl ||
        before.oidcClientId !== next.oidcClientId;

      const refuseLockout = async () => {
        // 내부망 http 허용을 끈 탓이면(켜 두면 괜찮으면) 그렇게 알린다
        const keepHttp = { ...next, oidcAllowPrivateHttp: before.oidcAllowPrivateHttp };
        if (
          next.oidcLogin &&
          before.oidcAllowPrivateHttp !== next.oidcAllowPrivateHttp &&
          !(await loginGuard.locksOut({ policy: keepHttp, oidcSecretChanged: secretChanged }))
        ) {
          res
            .status(400)
            .json({ success: false, code: 'OIDC_PRIVATE_HTTP_LOCKOUT', error: OIDC_PRIVATE_HTTP_LOCKOUT_MESSAGE });
          return;
        }
        // 공급자 설정을 바꾼 탓이면(그대로 두면 괜찮으면) 그렇게 알린다
        const keepProvider = {
          ...next,
          oidcIssuer: before.oidcIssuer,
          oidcDiscoveryUrl: before.oidcDiscoveryUrl,
          oidcClientId: before.oidcClientId,
          oidcAllowPrivateHttp: before.oidcAllowPrivateHttp,
        };
        if (next.oidcLogin && providerChanged() && !(await loginGuard.locksOut({ policy: keepProvider }))) {
          res.status(400).json({ success: false, code: 'OIDC_PROVIDER_LOCKOUT', error: OIDC_PROVIDER_LOCKOUT_MESSAGE });
          return;
        }
        // 주소를 바꾼 탓이면 그렇게 알린다 (주소를 그대로 두면 괜찮은지로 가른다)
        const keepSite = { ...next, passkeyRpId: before.passkeyRpId, passkeyOrigins: before.passkeyOrigins };
        if (!siteChanged || (await loginGuard.locksOut({ policy: keepSite }))) return sendLastLoginMethod(res);
        res.status(400).json({ success: false, code: 'PASSKEY_SITE_LOCKOUT', error: PASSKEY_SITE_LOCKOUT_MESSAGE });
      };
      if (await loginGuard.locksOut({ policy: next, oidcSecretChanged: secretChanged })) return await refuseLockout();
      // 싱글 사인온만 남는데 지금 연 주소가 돌아올 주소에서 빠지면, 로그아웃한 뒤 이 주소로는 들어올 수 없다
      const origin = req.get('origin');
      if (
        origin &&
        next.oidcLogin &&
        !(await oidc.address(next, origin)).ok &&
        (await loginGuard.locksOut({ policy: { ...next, oidcLogin: false } }))
      ) {
        res.status(400).json({ success: false, code: 'OIDC_SITE_LOCKOUT', error: OIDC_SITE_LOCKOUT_MESSAGE });
        return;
      }
      const self = req.auth!.userId;
      if (
        next.requireMfa &&
        !(await hasSecondFactor(services, next, self)) &&
        (!before.requireMfa || (await hasSecondFactor(services, before, self)))
      ) {
        res.status(400).json({ success: false, code: 'MFA_SELF_REQUIRED', error: MFA_SELF_REQUIRED_MESSAGE });
        return;
      }
      if (!(await pinStepUp(services, req, res))) return;

      // 서버가 바깥 주소를 부르는 일이라 PIN 확인 뒤에 한다
      let privateHttp: boolean | null = null;
      if (next.oidcIssuer && (enabling || providerChanged())) {
        const check = await oidc.checkProvider(next, newSecret);
        if (!check.ok) {
          res.status(400).json({
            success: false,
            code: 'OIDC_DISCOVERY_FAILED',
            error:
              check.reason === 'insecure_endpoint'
                ? '싱글 사인온 공급자가 알려 준 주소가 https가 아닙니다. 내부망 주소라면 "내부망 http 공급자 허용"을 켜세요.'
                : check.reason === 'public_address'
                  ? '내부망 이름이 공인 IP로 풀려 http로 연결하지 않았습니다. https를 쓰거나 사설 IP를 적으세요.'
                  : '싱글 사인온 공급자의 설정(Discovery)을 확인하지 못했습니다. 발급자 URL과 Discovery URL을 확인하세요.',
            reason: check.reason,
            ...(check.found ? { found: check.found } : {}),
          });
          return;
        }
        next.oidcIssuer = check.issuer;
        privateHttp = check.privateHttp;
      }
      const save = async () => {
        if (clearSecret) await oidc.saveSecret(null);
        else if (newSecret !== null) await oidc.saveSecret(newSecret);
        await services.authPolicy.save(next);
        if (privateHttp !== null) await oidc.rememberPrivateHttp(next, privateHttp);
      };
      if (!(await loginGuard.apply({ policy: next, oidcSecretChanged: secretChanged }, save))) return await refuseLockout();
      if (siteChanged) passkeys.forgetChallenges();
      await audit.recordFor(req, {
        action: 'admin.security.update',
        detail: describePolicyChange(before, next, secretChanged),
      });
      res.json({ success: true, data: await securityOverview(req.auth!.userId) });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /admin/factory-reset — 완전 초기화
   *
   * 모듈 표(가계부·구독 등) → Core 표 삭제 → installed.lock + 설정 파일의 설치 값 제거
   * → 응답 뒤 같은 프로세스에서 설치 모드로 전환 (재시작 없음)
   *
   * 필수: 관리자 + 관리자 PIN
   */
  router.post('/factory-reset', adminGuard, async (req, res) => {
    const parsed = ResetBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    // PIN 확인 (증표 또는 본문 pin, 시도 제한)
    try {
      if (!(await pinStepUp(services, req, res))) return;
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
      return;
    }

    // 예전 위치(저장소 루트)의 설치 표시로 돌고 있으면 초기화하지 않는다.
    // 예전 파일은 지우지 않으므로, 테이블만 지우면 재시작 뒤에도 "설치됨"으로 남아 빈 DB로 뜬다.
    if (getInstallState().location === 'legacy') {
      res.status(409).json({
        success: false,
        error:
          '예전 위치의 설치 파일로 실행 중이라 완전 초기화를 할 수 없습니다. 서버를 멈추고 이전 도구(pnpm fieldstack migrate-data)로 데이터 폴더에 옮긴 뒤 다시 시도하세요.',
      });
      return;
    }

    try {
      // 모듈 표 → Core 표 순서로 모두 삭제 — 하나가 실패해도 나머지는 계속 (실패한 표는 로그·응답에 남김)
      const { dropped, failed } = await dropAllTables(services.db, hooks.modulesDir ?? resolveModulesDir());
      log.warn('admin', `factory reset: ${dropped.length} table(s) dropped`, {
        failed: failed.map((f) => f.table),
      });

      // lock + config 삭제 → Setup 모드로 복귀
      pinGrants.revokeAll();
      clearInstalled();
      clearConfig();

      res.json({
        success: true,
        data: {
          message: '완전 초기화 완료. 설치 화면으로 돌아갑니다.',
          ...(failed.length > 0 ? { failedTables: failed.map((f) => f.table) } : {}),
        },
      });

      // 응답을 보낸 뒤 설치 모드로 전환 (재시작 없음)
      res.on('finish', () => {
        void Promise.resolve(hooks.onFactoryReset?.()).catch((err: unknown) => {
          log.error('admin', 'factory reset: switching to setup mode failed', err);
        });
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /admin/partial-reset — 부분 초기화
   *
   * 공유 링크와 공유 링크 열람 기록만 비운다.
   * 사용자 계정·초대 링크·관리자 PIN·시스템 설정·모듈 데이터(가계부·구독 등)는 유지.
   * installed.lock은 유지되므로 앱 모드가 그대로 계속된다.
   *
   * 필수: 관리자 + 관리자 PIN
   */
  router.post('/partial-reset', adminGuard, async (req, res) => {
    const parsed = ResetBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    // PIN 확인 (증표 또는 본문 pin, 시도 제한)
    try {
      if (!(await pinStepUp(services, req, res))) return;
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
      return;
    }

    try {
      const db = services.db;

      // 데이터 테이블만 비움 — 계정·설정 테이블은 건드리지 않음
      for (const table of PARTIAL_RESET_TABLES) {
        try {
          await db.query(`DELETE FROM "${table}"`);
        } catch {
          // 테이블이 없으면 무시
        }
      }

      await audit.recordFor(req, { action: 'admin.reset.partial', detail: `비운 표: ${PARTIAL_RESET_TABLES.join(', ')}` });
      res.json({ success: true, data: { message: '부분 초기화 완료.' } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── Cloudflare Tunnel (관리자만) ───────────────────────────────

  /** GET /admin/tunnel/status */
  router.get('/tunnel/status', adminGuard, (_req, res) => {
    res.json({ success: true, data: tunnelManager.status });
  });

  /** GET /admin/tunnel/config — 저장된 토큰은 돌려주지 않고 있는지(hasToken)만 알린다 */
  router.get('/tunnel/config', adminGuard, (_req, res) => {
    res.json({ success: true, data: tunnelManager.getPublicConfig() });
  });

  /** PUT /admin/tunnel/config — token을 비우거나 빼면 저장된 토큰을 그대로 둔다 */
  const TunnelConfigBody = z.object({
    mode: z.enum(['quick', 'named']),
    token: z.string().optional(),
  });

  // 터널 토큰·설정과 시작(바깥에 공개)은 PIN 확인 — 멈추기는 PIN 없이
  router.put('/tunnel/config', adminGuard, pinGuard, async (req, res) => {
    const parsed = TunnelConfigBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }
    tunnelManager.setConfig(parsed.data);
    // 토큰 값은 남기지 않고, 바꿨는지만
    await audit.recordFor(req, {
      action: 'admin.tunnel.config',
      detail: `방식 ${parsed.data.mode}${parsed.data.token ? ', 토큰 바꿈' : ''}`,
    });
    res.json({ success: true, data: tunnelManager.getPublicConfig() });
  });

  /** POST /admin/tunnel/start */
  router.post('/tunnel/start', adminGuard, pinGuard, async (req, res) => {
    try {
      const { url } = await tunnelManager.start();
      await audit.recordFor(req, { action: 'admin.tunnel.start', target: url ? `url:${url}` : null });
      res.json({ success: true, data: { url } });
    } catch (err) {
      await audit.recordFor(req, { action: 'admin.tunnel.start', result: 'failure', detail: (err as Error).message });
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /admin/tunnel/stop */
  router.post('/tunnel/stop', adminGuard, async (req, res) => {
    try {
      tunnelManager.stop();
      await audit.recordFor(req, { action: 'admin.tunnel.stop' });
      res.json({ success: true });
    } catch (err) {
      await audit.recordFor(req, { action: 'admin.tunnel.stop', result: 'failure', detail: (err as Error).message });
      res.status(400).json({ success: false, error: (err as Error).message });
    }
  });

  return router;
}
