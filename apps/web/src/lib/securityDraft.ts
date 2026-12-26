// 관리 화면 보안 탭의 저장 전 초안 (F5 후속).
// "내 2단계 인증 등록"처럼 저장 전에 설정을 다시 읽어도, 사용자가 고친 칸은 남아야 한다.

import { passkeyRpIdUsable, type PasskeySite } from "@fieldstack/core/browser";

export interface AuthPolicy {
  passwordLogin: boolean;
  passkeyLogin: boolean;
  /** 스스로 가입 (꺼져 있어도 초대 링크로는 가입할 수 있음) */
  registration: boolean;
  requireMfa: boolean;
  /** 패스키 Relying Party ID. 비어 있으면 서버 설정의 주소(ALLOWED_ORIGINS·APP_URL)나 연 주소를 따른다 */
  passkeyRpId: string;
  /** 허용된 오리진 (초안에서는 입력 칸의 줄 그대로 — 빈 줄·공백이 있을 수 있음) */
  passkeyOrigins: string[];
}

/** 오리진 줄을 비교할 모양으로 (공백·빈 줄 빼기) */
const lines = (origins: string[]): string => origins.map((o) => o.trim()).filter(Boolean).join("\n");

const sameOrigins = (a: string[], b: string[]): boolean => lines(a) === lines(b);

export function samePasskeySite(a: AuthPolicy, b: AuthPolicy): boolean {
  return a.passkeyRpId.trim() === b.passkeyRpId.trim() && sameOrigins(a.passkeyOrigins, b.passkeyOrigins);
}

export function samePolicy(a: AuthPolicy, b: AuthPolicy): boolean {
  return (
    a.passwordLogin === b.passwordLogin &&
    a.passkeyLogin === b.passkeyLogin &&
    a.registration === b.registration &&
    a.requireMfa === b.requireMfa &&
    samePasskeySite(a, b)
  );
}

/** 주소 규칙을 바꾸면 쓸 수 없게 되는 패스키 수 */
export function passkeysLost(counts: { rpId: string; count: number }[], before: PasskeySite, after: PasskeySite): number {
  return counts
    .filter((c) => passkeyRpIdUsable(c.rpId, before) && !passkeyRpIdUsable(c.rpId, after))
    .reduce((sum, c) => sum + c.count, 0);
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
    passkeyRpId: draft.passkeyRpId !== savedBefore.passkeyRpId ? draft.passkeyRpId : savedNow.passkeyRpId,
    passkeyOrigins: sameOrigins(draft.passkeyOrigins, savedBefore.passkeyOrigins) ? savedNow.passkeyOrigins : draft.passkeyOrigins,
  };
}
