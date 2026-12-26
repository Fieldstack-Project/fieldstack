import type { Request, Response } from 'express';

import type { UserAuthService } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { AuthPolicyService } from './auth-policy';
import { hasOidcFactor, hasPasskeyFactor } from './mfa-gate';
import type { OidcService } from './oidc';
import type { PasskeyService } from './passkeys';
import type { PinGrantStore } from './pin-step-up';

// ── 로그인 방법을 바꾸기 전 본인 확인 (패스키 등록·지우기, 싱글 사인온 연결·해제) ─────────
//
// 패스키와 싱글 사인온 연결은 그것만으로 로그인할 수 있게 되므로, 잠깐 열린 화면이나 훔친 토큰으로 남의 것을 심지 못하게
// 본인 확인을 다시 받는다 (5분 증표, 헤더 X-Identity-Token). 쓸 수 있는 방법은 그 사람의 로그인보다 약하지 않게 고른다:
//   - TOTP를 등록한 사람: 인증 앱 코드 (비밀번호만으로는 안 됨 — 2단계 인증을 비켜 가지 못하게)
//   - 2단계 인증 요구가 켜져 있고 패스키만 있는 사람: 그 패스키
//   - 그 밖: 비밀번호(본인이 정한 것이 있을 때), 연결해 둔 싱글 사인온으로 다시 로그인
//   - 이 주소에서 쓸 수 있는 패스키가 있으면 누구나 패스키로도 확인할 수 있다
//   - 관리자가 싱글 사인온을 2단계 인증으로 인정했으면, 연결한 사람은 누구나 그것으로도 확인할 수 있다

export const IDENTITY_TOKEN_HEADER = 'x-identity-token';

export interface IdentityConfirmDeps {
  userAuth: UserAuthService;
  authPolicy: AuthPolicyService;
  passkeys: PasskeyService;
  oidc: OidcService;
  identityGrants: PinGrantStore;
}

export interface ConfirmMethods {
  password: boolean;
  totp: boolean;
  passkey: boolean;
  oidc: boolean;
}

/** 이 사용자가 본인 확인에 쓸 수 있는 방법. rpId: 지금 연 주소의 패스키 주소 (패스키를 쓸 수 없는 주소면 null) */
export async function confirmMethods(
  deps: IdentityConfirmDeps,
  userId: string,
  rpId: string | null,
): Promise<ConfirmMethods> {
  const { userAuth, passkeys, oidc } = deps;
  const policy = await deps.authPolicy.get();
  const totp = await userAuth.hasVerifiedTotp(userId);
  const passkeyOnly = !totp && policy.requireMfa && (await hasPasskeyFactor(deps, policy, userId));
  const oidcTrusted = await hasOidcFactor(deps, policy, userId);
  const oidcOnly = !totp && policy.requireMfa && oidcTrusted;
  const linked =
    (await oidc.ready(policy)) && (await oidc.identityOf(userId, policy.oidcIssuer)) !== null;
  return {
    password: !totp && !passkeyOnly && !oidcOnly && (await userAuth.hasPassword(userId)),
    totp,
    passkey: rpId !== null && (await passkeys.hasForRpId(userId, rpId)),
    oidc: linked && (oidcTrusted || (!totp && !passkeyOnly)),
  };
}

/** 등록·지우기·연결 앞에서 본인 확인 증표를 확인한다. 없으면 답하고 false */
export function identityConfirmed(deps: Pick<IdentityConfirmDeps, 'identityGrants'>, req: Request, res: Response): boolean {
  const { userId, sessionId } = req.auth!;
  if (deps.identityGrants.check(req.get(IDENTITY_TOKEN_HEADER), userId, sessionId)) return true;
  res.status(403).json({ success: false, code: 'IDENTITY_REQUIRED', error: '본인 확인을 다시 해 주세요.' });
  return false;
}
