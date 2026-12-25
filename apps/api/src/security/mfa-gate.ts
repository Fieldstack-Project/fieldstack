import type { NextFunction, Request, RequestHandler, Response } from 'express';

import type {
  JwtSessionManagerImpl,
  UserAuthService,
} from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { AuthPolicyService } from './auth-policy';

// ── 2단계 인증 요구 (보안 탭, 5부 F5 ①) ─────────────────────────────
//
// 관리자가 "2단계 인증 요구"를 켜면, TOTP를 등록하지 않은 사용자는 로그인해도 등록·로그아웃 말고는 쓸 수 없다.
// 화면이 등록 화면으로 보내는 것만으로는 API를 막지 못하므로 서버가 모든 로그인 요청 앞에서 확인한다.
// 등록하면(확인 코드까지) 바로 풀린다. 끄면 다음 요청부터 풀린다 (설정은 몇 초 기억 — AuthPolicyService).

/** 2단계 인증을 등록하지 않았어도 쓸 수 있는 요청 */
const ALLOWED = new Set([
  'POST /auth/totp/enroll',
  'POST /auth/totp/confirm',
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
  '관리자가 2단계 인증을 필수로 정했습니다. 2단계 인증(TOTP)을 등록해야 앱을 쓸 수 있습니다.';

export interface MfaGateDeps {
  jwtManager: JwtSessionManagerImpl;
  userAuth: UserAuthService;
  authPolicy: AuthPolicyService;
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
      return deps.userAuth.hasVerifiedTotp(userId);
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
