import type { TFunction } from 'i18next';

import type { SsoAddressIssue } from '@fieldstack/core/browser';

import type { IdentityGrant } from './identityGrant';
import type { ConfirmMethods } from './passkeys';

// 싱글 사인온(OIDC) 화면 공용 (5부 F5 ③).
// 단추를 누르면 공급자 화면으로 옮겨 갔다가 /#sso/<번호>로 돌아온다. 번호는 쓸모가 한 번뿐이고 이 브라우저에서만 통한다.
// 토큰은 주소에 싣지 않고 POST /auth/oidc/finish의 답으로만 받는다.

/** 로그인·가입 화면에 그릴 단추 (GET /auth/methods, POST /auth/invite/check) */
export interface SsoInfo {
  displayName: string;
  /** 이 주소에서 쓸 수 없는 이유 */
  issue: SsoAddressIssue | null;
}

/** GET /auth/oidc — 내 연결 */
export interface SsoOverview {
  enabled: boolean;
  displayName: string;
  issue: SsoAddressIssue | null;
  linked: { email: string | null; createdAt: string; lastUsedAt: string | null } | null;
  confirmMethods: ConfirmMethods;
}

/** 연결·본인 확인에서 돌아왔을 때 서버가 이어 주는 로그인 (갔다 오기 전과 같은 세션) */
export interface SsoLogin {
  tokens: { accessToken: string; refreshToken: string };
  email: string;
  isAdmin: boolean;
  isTempPassword: boolean;
  mfaSetupRequired: boolean;
  remember: boolean;
}

export type SsoResult =
  | ({ type: 'session' } & SsoLogin)
  | { type: 'totp_required'; challengeId: string; email: string; remember: boolean }
  | { type: 'linked'; login: SsoLogin }
  | ({ type: 'confirmed'; login: SsoLogin } & IdentityGrant);

/** 개인 설정으로 돌아왔을 때 보여 줄 한 줄 */
export interface SsoNotice {
  ok: boolean;
  text: string;
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
type Outcome<T> = { ok: true; value: T } | { ok: false; code?: string; error: string };

const ERRORS: Record<string, string> = {
  OIDC_LOGIN_DISABLED: 'sso.errors.disabled',
  OIDC_ADDRESS: 'sso.block.otherAddress',
  OIDC_UNREACHABLE: 'sso.errors.unreachable',
  OIDC_EXPIRED: 'sso.errors.expired',
  OIDC_CANCELLED: 'sso.errors.cancelled',
  OIDC_FAILED: 'sso.errors.failed',
  OIDC_EMAIL_REQUIRED: 'sso.errors.emailRequired',
  OIDC_ACCOUNT_EXISTS: 'sso.errors.accountExists',
  OIDC_NOT_REGISTERED: 'sso.errors.notRegistered',
  OIDC_LINK_TAKEN: 'sso.errors.linkTaken',
  OIDC_ALREADY_LINKED: 'sso.errors.alreadyLinked',
  OIDC_CONFIRM_MISMATCH: 'sso.errors.confirmMismatch',
  LAST_OWN_LOGIN_METHOD: 'sso.errors.lastOwnMethod',
  LAST_LOGIN_METHOD: 'adminSecurity.lastLoginMethod',
  ACCOUNT_DISABLED: 'passkeys.errors.accountDisabled',
  IDENTITY_REQUIRED: 'passkeys.confirm.again',
  INVITE_INVALID: 'signup.errors.inviteInvalid',
  INVITE_EXPIRED: 'signup.errors.inviteExpired',
  INVITE_USED_UP: 'signup.errors.inviteUsedUp',
  INVITE_REVOKED: 'signup.errors.inviteRevoked',
  INVITE_EMAIL_MISMATCH: 'signup.errors.inviteEmail',
};

/** 서버가 거절한 이유를 화면 언어로 */
export function ssoErrorText(
  t: TFunction,
  status: number,
  body: { code?: string; hosts?: string[] },
): string {
  if (status === 429) return t('signup.errors.locked');
  if (body.code === 'PASSKEY_REQUIRED')
    return t('sso.errors.passkeyRequired', { hosts: (body.hosts ?? []).join(', ') });
  return t(ERRORS[body.code ?? ''] ?? 'sso.errors.server');
}

async function send<T>(
  t: TFunction,
  fetcher: Fetcher,
  method: string,
  url: string,
  body?: unknown,
  identity?: string,
): Promise<Outcome<T>> {
  try {
    const res = await fetcher(url, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(identity ? { 'X-Identity-Token': identity } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      code?: string;
      hosts?: string[];
      data?: T;
    };
    if (res.ok && json.success) return { ok: true, value: json.data as T };
    return {
      ok: false,
      error: ssoErrorText(t, res.status, json),
      ...(json.code ? { code: json.code } : {}),
    };
  } catch {
    return { ok: false, error: t('sso.errors.server') };
  }
}

// ── 갔다 오기 ─────────────────────────────────────────────────

/** 돌아온 뒤 열 화면 (해시). 비밀값은 넣지 않는다 */
const RETURN_KEY = 'fs_sso_return';

/** 서버에서 공급자 주소를 받아 그리로 옮겨 간다. 못 가면 이유를 돌려준다 (갔으면 이 화면은 곧 사라진다) */
export async function leaveForSso(
  t: TFunction,
  fetcher: Fetcher,
  path: '/auth/oidc/start' | '/auth/oidc/link/start' | '/auth/oidc/confirm/start',
  o: { body?: Record<string, unknown>; identity?: string; returnTo: string },
): Promise<{ ok: true } | { ok: false; code?: string; error: string }> {
  const start = await send<{ url: string }>(t, fetcher, 'POST', path, o.body ?? {}, o.identity);
  if (!start.ok) return start;
  try {
    sessionStorage.setItem(RETURN_KEY, o.returnTo);
  } catch {
    /* 돌아온 뒤 첫 화면이 열릴 뿐 */
  }
  window.location.assign(start.value.url);
  return { ok: true };
}

/** "#sso/<번호>"면 번호를 (모르는 모양이면 빈 글자), 아니면 null */
export function ssoReturnId(hash: string): string | null {
  if (!hash.startsWith('#sso/')) return null;
  const id = hash.slice('#sso/'.length);
  return /^[0-9a-f]{64}$/.test(id) ? id : '';
}

/** 돌아온 뒤 열 화면으로 쓸 수 있는 해시만 ("#sso/…"로 되돌아가지 않게) */
export function ssoReturnHash(saved: string | null): string {
  return saved && /^#[a-z]/.test(saved) && !saved.startsWith('#sso') ? saved : '#login';
}

/** 앱이 켜질 때 한 번: 공급자에서 돌아온 주소면 번호를 꺼내고, 주소 칸은 원래 보던 화면으로 바꾼다 */
export function takeSsoReturn(): string | null {
  const id = ssoReturnId(window.location.hash);
  if (id === null) return null;
  let saved: string | null = null;
  try {
    saved = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
  } catch {
    /* ignore */
  }
  window.history.replaceState(null, '', ssoReturnHash(saved));
  return id;
}

/**
 * 결과를 꺼낸다. apiFetch를 쓰지 않는다 — 돌아온 직후 이 탭의 토큰은 예전 것일 수 있어, 그것으로 갱신하다 로그아웃되지 않게.
 * 토큰이 있으면 그대로 보여 주기만 하고(다른 사람의 로그인이면 서버가 거절), 이어 갈 로그인은 답으로 받는다.
 */
export const finishSso = (t: TFunction, id: string, token: string | null) =>
  send<SsoResult>(
    t,
    (url, init) => {
      const headers = new Headers(init?.headers);
      if (token) headers.set('Authorization', `Bearer ${token}`);
      return fetch(url, { ...init, headers });
    },
    'POST',
    '/auth/oidc/finish',
    { id },
  );

export const unlinkSso = (t: TFunction, fetcher: Fetcher, identity: string) =>
  send<undefined>(t, fetcher, 'DELETE', '/auth/oidc', undefined, identity);
