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
  /** 싱글 사인온 (5부 F5 ③). 클라이언트 시크릿은 서버가 돌려주지 않으므로 초안에 없다 — 새로 적은 값만 따로 보낸다 */
  oidcLogin: boolean;
  /** 싱글 사인온으로 로그인하면 2단계 인증까지 마친 것으로 볼지 */
  oidcTrustMfa: boolean;
  /** 내부망 주소의 http 공급자를 받을지 (공인 주소는 켜도 https만) */
  oidcAllowPrivateHttp: boolean;
  oidcDisplayName: string;
  oidcIssuer: string;
  oidcDiscoveryUrl: string;
  oidcClientId: string;
}

const SWITCHES = [
  "passwordLogin",
  "passkeyLogin",
  "registration",
  "requireMfa",
  "oidcLogin",
  "oidcTrustMfa",
  "oidcAllowPrivateHttp",
] as const;
const PROVIDER = ["oidcIssuer", "oidcDiscoveryUrl", "oidcClientId"] as const;
const TEXTS = ["passkeyRpId", "oidcDisplayName", ...PROVIDER] as const;

/** 오리진 줄을 비교할 모양으로 (공백·빈 줄 빼기) */
const lines = (origins: string[]): string => origins.map((o) => o.trim()).filter(Boolean).join("\n");

const sameOrigins = (a: string[], b: string[]): boolean => lines(a) === lines(b);

export function samePasskeySite(a: AuthPolicy, b: AuthPolicy): boolean {
  return a.passkeyRpId.trim() === b.passkeyRpId.trim() && sameOrigins(a.passkeyOrigins, b.passkeyOrigins);
}

export function samePolicy(a: AuthPolicy, b: AuthPolicy): boolean {
  return (
    SWITCHES.every((k) => a[k] === b[k]) &&
    TEXTS.every((k) => a[k].trim() === b[k].trim()) &&
    samePasskeySite(a, b)
  );
}

/** 어느 공급자의 어느 앱인지가 그대로인지 (표시 이름은 빼고) */
export function sameOidcProvider(a: AuthPolicy, b: AuthPolicy): boolean {
  return PROVIDER.every((k) => a[k].trim() === b[k].trim());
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
  const merged = { ...savedNow };
  for (const k of SWITCHES) if (draft[k] !== savedBefore[k]) merged[k] = draft[k];
  for (const k of TEXTS) if (draft[k] !== savedBefore[k]) merged[k] = draft[k];
  if (!sameOrigins(draft.passkeyOrigins, savedBefore.passkeyOrigins)) merged.passkeyOrigins = draft.passkeyOrigins;
  return merged;
}
