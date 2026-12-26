import type { AddressIssue } from './passkeys';
import type { SsoInfo } from './sso';

// 초대 링크 — 관리 화면(만들기·목록)과 가입 화면이 함께 쓰는 모양과 계산.

export type InviteStatus = 'active' | 'expired' | 'used_up' | 'revoked';

/** GET /admin/invite-links */
export interface InviteLink {
  id: string;
  note: string | null;
  email: string | null;
  maxUses: number;
  usedCount: number;
  expiresAt: string;
  createdAt: string;
  createdBy: string | null;
  status: InviteStatus;
}

/** POST /auth/invite/check */
export interface InviteInfo {
  email: string | null;
  expiresAt: string;
  passwordLogin: boolean;
  passkeyLogin: boolean;
  passkeyIssue: AddressIssue | null;
  /** 싱글 사인온으로도 가입할 수 있으면 그 단추 */
  oidc?: SsoInfo | null;
}

/** 관리자에게 보여 줄 링크: 서버가 공개 주소를 알면 그 주소, 모르면 지금 연 주소 */
export function inviteUrl(made: { url: string | null; token: string }, origin: string): string {
  return made.url ?? `${origin}/#invite/${made.token}`;
}

/** 남은 기간을 화면에 적을 단위로 (이틀쯤부터는 일, 그보다 짧으면 시간·분) */
export function timeLeft(
  expiresAt: string,
  now: number,
): { unit: 'days' | 'hours' | 'minutes'; n: number } {
  const minutes = Math.max(0, (new Date(expiresAt).getTime() - now) / 60_000);
  if (minutes >= 36 * 60) return { unit: 'days', n: Math.round(minutes / (24 * 60)) };
  if (minutes >= 90) return { unit: 'hours', n: Math.round(minutes / 60) };
  return { unit: 'minutes', n: Math.ceil(minutes) };
}
