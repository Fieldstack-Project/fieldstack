// 관리 화면 보안 탭의 저장 전 초안 (F5 후속).
// "내 2단계 인증 등록"처럼 저장 전에 설정을 다시 읽어도, 사용자가 고친 칸은 남아야 한다.

export type Registration = "off" | "whitelist" | "open";

export interface AuthPolicy {
  passwordLogin: boolean;
  passkeyLogin: boolean;
  registration: Registration;
  requireMfa: boolean;
}

/**
 * 다시 읽은 뒤 초안 맞추기: 사용자가 고친 칸(초안이 이전 저장값과 다른 칸)은 그대로,
 * 고치지 않은 칸은 새로 읽은 저장값을 따른다.
 */
export function mergeDraft(savedBefore: AuthPolicy, draft: AuthPolicy, savedNow: AuthPolicy): AuthPolicy {
  return {
    passwordLogin: draft.passwordLogin !== savedBefore.passwordLogin ? draft.passwordLogin : savedNow.passwordLogin,
    passkeyLogin: draft.passkeyLogin !== savedBefore.passkeyLogin ? draft.passkeyLogin : savedNow.passkeyLogin,
    registration: draft.registration !== savedBefore.registration ? draft.registration : savedNow.registration,
    requireMfa: draft.requireMfa !== savedBefore.requireMfa ? draft.requireMfa : savedNow.requireMfa,
  };
}
