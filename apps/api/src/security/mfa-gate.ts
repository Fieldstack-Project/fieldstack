import type { NextFunction, Request, RequestHandler, Response } from 'express';

import type {
  JwtSessionManagerImpl,
  UserAuthService,
} from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { AuthPolicy, AuthPolicyService } from './auth-policy';
import type { PasskeyService } from './passkeys';

// ── 2단계 인증 요구 (보안 탭, 5부 F5 ①) ─────────────────────────────
//
// 관리자가 "2단계 인증 요구"를 켜면, TOTP도 패스키도 등록하지 않은 사용자는 로그인해도 등록·로그아웃 말고는 쓸 수 없다.
// 화면이 등록 화면으로 보내는 것만으로는 API를 막지 못하므로 서버가 모든 로그인 요청 앞에서 확인한다.
// 등록하면(확인 코드까지) 바로 풀린다. 끄면 다음 요청부터 풀린다 (설정은 몇 초 기억 — AuthPolicyService).

/** 2단계 인증을 등록하지 않았어도 쓸 수 있는 요청 */
const ALLOWED = new Set([
  'POST /auth/totp/enroll',
  'POST /auth/totp/confirm',
  'GET /auth/passkey',
  'POST /auth/passkey/confirm/options',
  'POST /auth/passkey/confirm',
  'POST /auth/passkey/register/options',
  'POST /auth/passkey/register/verify',
  'POST /auth/logout',
  'POST /auth/refresh',
  'GET /auth/me',
  'GET /auth/methods',
  // 언어·테마를 불러오는 개인 설정 읽기 (등록 화면도 사용자의 언어로 보이게)
  'GET /core/users/me/settings',
  // 첫 로그인 언어 맞추기 (언어 열만 바꿈 — 등록 화면도 브라우저 언어로)
  'POST /core/users/me/settings/detect-language',
]);

export const MFA_SETUP_REQUIRED_ERROR =
  '관리자가 2단계 인증을 필수로 정했습니다. 2단계 인증(인증 앱이나 패스키)을 등록해야 앱을 쓸 수 있습니다.';

export interface MfaGateDeps {
  jwtManager: JwtSessionManagerImpl;
  userAuth: UserAuthService;
  authPolicy: AuthPolicyService;
  passkeys: PasskeyService;
}

/** 패스키로 2단계 인증을 채우는지: 패스키 로그인이 켜져 있고 쓸 수 있는 패스키가 있을 때만 */
export async function hasPasskeyFactor(
  deps: Pick<MfaGateDeps, 'passkeys'>,
  policy: AuthPolicy,
  userId: string,
): Promise<boolean> {
  return policy.passkeyLogin && (await deps.passkeys.hasUsable(userId));
}

/** 2단계 인증 요구를 채웠는지 — TOTP나 패스키 가운데 하나 */
export async function hasSecondFactor(
  deps: Pick<MfaGateDeps, 'passkeys' | 'userAuth'>,
  policy: AuthPolicy,
  userId: string,
): Promise<boolean> {
  return (await deps.userAuth.hasVerifiedTotp(userId)) || (await hasPasskeyFactor(deps, policy, userId));
}

export function createMfaGate(deps: MfaGateDeps): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    // 로그인 토큰이 없는 요청(로그인·가입·공유 링크·상태)은 각 라우트가 알아서 막는다
    if (!header?.startsWith('Bearer ') || ALLOWED.has(`${req.method} ${req.path}`)) {
      next();
      return;
    }
    void (async () => {
      const policy = await deps.authPolicy.get().catch(() => null);
      if (!policy?.requireMfa) return true;
      let userId: string;
      try {
        userId = (await deps.jwtManager.verifyAccessToken(header.slice(7))).userId;
      } catch {
        return true; // 끊긴·지난 토큰 — 라우트가 401로 답한다
      }
      return hasSecondFactor(deps, policy, userId);
    })()
      .then((ok) => {
        if (ok) {
          next();
          return;
        }
        res.setHeader('x-mfa-setup', 'required');
        res.status(403).json({ success: false, code: 'MFA_SETUP_REQUIRED', error: MFA_SETUP_REQUIRED_ERROR });
      })
      .catch(() => next());
  };
}
