/**
 * Fieldstack 브라우저 인증 유틸리티
 *
 * apiFetch  — 인증 토큰 자동 첨부 + 만료 시 자동 갱신 (raw Response 반환)
 * apiCall   — apiFetch + Fieldstack JSON 응답({ success, data, error }) 파싱
 * FS_TOKEN, FS_REFRESH — sessionStorage 키 상수
 *
 * 사용법:
 *   import { apiFetch, apiCall, setSessionExpiredHandler } from '@fieldstack/core/browser';
 */

/** sessionStorage 인증 토큰 키 */
export const FS_TOKEN = 'fs_token';
/** sessionStorage 리프레시 토큰 키 */
export const FS_REFRESH = 'fs_refresh';

const SS_TOKEN = FS_TOKEN;
const SS_REFRESH = FS_REFRESH;

type SessionExpiredHandler = () => void;
let sessionExpiredHandler: SessionExpiredHandler | null = null;

/** 로그인 성공 시 호출 — 세션 만료(리프레시 실패) 시 실행할 콜백 등록 */
export function setSessionExpiredHandler(cb: SessionExpiredHandler | null): void {
  sessionExpiredHandler = cb;
}

// 동시 다발 401에 대해 refresh 요청을 한 번만 보내도록 직렬화
let inflightRefresh: Promise<string | null> | null = null;

async function tryRefresh(): Promise<string | null> {
  if (inflightRefresh) return inflightRefresh;

  inflightRefresh = (async () => {
    const refreshToken = sessionStorage.getItem(SS_REFRESH);
    if (!refreshToken) return null;

    try {
      const res = await fetch('/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      type RefreshResp = {
        success: boolean;
        data?: { accessToken: string; refreshToken: string };
      };
      const json = (await res.json()) as RefreshResp;
      if (!res.ok || !json.success || !json.data) return null;

      sessionStorage.setItem(SS_TOKEN, json.data.accessToken);
      sessionStorage.setItem(SS_REFRESH, json.data.refreshToken);
      return json.data.accessToken;
    } catch {
      return null;
    } finally {
      inflightRefresh = null;
    }
  })();

  return inflightRefresh;
}

// ── 관리자 PIN 확인 (중요한 작업 전에 서버가 묻는 PIN) ────────────────────────
// 맞는 PIN을 넣으면 서버가 5분짜리 확인 토큰을 응답 헤더로 줍니다. 토큰은 이 창의
// 메모리에만 두고(sessionStorage에 넣지 않음) 다음 요청에 X-Admin-Pin-Token으로 붙입니다.
// 서버가 403 + `x-admin-pin: required`로 답하면 등록된 PIN 창을 띄우고, PIN을 맞히면
// 원래 요청을 한 번 다시 보냅니다.

/** 서버가 준 PIN 확인 토큰과 끝나는 시각(ms) */
export interface AdminPinGrant {
  token: string;
  expiresAt: number;
}

/** PIN 창을 띄우는 함수 — PIN을 맞혀 토큰을 받았으면 true, 취소하면 false */
export type AdminPinPromptHandler = (info: { pinSet: boolean }) => Promise<boolean>;

let pinGrant: AdminPinGrant | null = null;
let pinPromptHandler: AdminPinPromptHandler | null = null;
let inflightPinPrompt: Promise<boolean> | null = null;
let mfaSetupHandler: (() => void) | null = null;

/** 지금 쓸 수 있는 PIN 확인 토큰 (없거나 끝났으면 null) */
export function getAdminPinGrant(): AdminPinGrant | null {
  if (pinGrant && pinGrant.expiresAt <= Date.now()) pinGrant = null;
  return pinGrant;
}

export function setAdminPinGrant(grant: AdminPinGrant | null): void {
  pinGrant = grant;
}

/** 로그아웃·세션 끝날 때 부름 */
export function clearAdminPinGrant(): void {
  pinGrant = null;
}

/** PIN이 필요할 때 띄울 창을 등록 (앱 맨 위에서 한 번) */
export function setAdminPinPromptHandler(cb: AdminPinPromptHandler | null): void {
  pinPromptHandler = cb;
}

/** "2단계 인증 등록이 먼저 필요" 응답을 받았을 때 부를 함수 등록 */
export function setMfaSetupRequiredHandler(cb: (() => void) | null): void {
  mfaSetupHandler = cb;
}

/** 응답 헤더에 새 PIN 확인 토큰이 있으면 기억합니다 (PIN 확인·변경·설정 응답). */
export function captureAdminPinGrant(res: Response): void {
  const token = res.headers.get('x-admin-pin-token');
  const expires = res.headers.get('x-admin-pin-expires');
  if (!token || !expires) return;
  const expiresAt = Number(expires); // 서버는 ms 숫자로 줌
  if (!Number.isFinite(expiresAt)) return;
  pinGrant = { token, expiresAt };
}

function askForPin(pinSet: boolean): Promise<boolean> {
  if (!pinPromptHandler) return Promise.resolve(false);
  if (inflightPinPrompt) return inflightPinPrompt;
  inflightPinPrompt = pinPromptHandler({ pinSet })
    .catch(() => false)
    .finally(() => {
      inflightPinPrompt = null;
    });
  return inflightPinPrompt;
}

function buildInit(init: RequestInit, token: string): RequestInit {
  const headers = new Headers(init.headers ?? undefined);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const grant = getAdminPinGrant();
  if (grant) headers.set('X-Admin-Pin-Token', grant.token);
  return { ...init, headers };
}

async function sendOnce(input: string, init: RequestInit): Promise<Response> {
  const token = sessionStorage.getItem(SS_TOKEN) ?? '';
  const res = await fetch(input, buildInit(init, token));

  if (res.status !== 401) return res;

  const newToken = await tryRefresh();
  if (!newToken) {
    pinGrant = null;
    sessionExpiredHandler?.();
    return res;
  }

  return fetch(input, buildInit(init, newToken));
}

/**
 * 인증이 필요한 API 요청에 사용하는 fetch 래퍼.
 * - sessionStorage의 fs_token을 Authorization 헤더에 자동 첨부한다.
 * - 401 응답 시 fs_refresh로 토큰을 갱신한 뒤 원본 요청을 한 번 재시도한다.
 * - 갱신도 실패하면 setSessionExpiredHandler()로 등록된 콜백을 호출하고
 *   원래 401 Response를 그대로 반환한다.
 * - 관리자 PIN이 필요하다는 403이면 PIN 창을 띄우고, 맞히면 한 번 다시 보낸다.
 *   취소하면 403 Response를 그대로 반환한다.
 * - 2단계 인증 등록이 먼저 필요하다는 403이면 등록된 함수를 부른다.
 */
export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const res = await sendOnce(input, init);
  captureAdminPinGrant(res);

  if (res.status === 403 && res.headers.get('x-mfa-setup') === 'required') {
    mfaSetupHandler?.();
    return res;
  }
  if (res.status !== 403 || res.headers.get('x-admin-pin') !== 'required') return res;

  pinGrant = null;
  const ok = await askForPin(res.headers.get('x-admin-pin-set') !== 'false');
  if (!ok || !getAdminPinGrant()) return res;

  const retry = await sendOnce(input, init);
  captureAdminPinGrant(retry);
  return retry;
}

/**
 * Fieldstack JSON API 호출 유틸리티.
 *
 * apiFetch 위에서 동작하며 Fieldstack 표준 응답 형식을 자동으로 파싱한다:
 *   { success: boolean; data?: T; error?: string }
 *
 * - Content-Type: application/json 헤더 자동 첨부
 * - 빈 응답(204 No Content 등)은 undefined로 반환
 * - success: false 시 error 메시지로 Error를 throw
 *
 * 모듈 api.ts에서 사용하는 표준 패턴:
 *   import { apiCall } from '@fieldstack/core/browser';
 *   const data = await apiCall<MyType>('/api/my-module/items');
 */
export async function apiCall<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers ?? undefined);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await apiFetch(path, { ...init, headers });
  const text = await res.text();
  if (!text) return undefined as T;
  const json = JSON.parse(text) as { success: boolean; data?: T; error?: unknown };
  if (!json.success) throw new Error(String(json.error ?? 'API error'));
  return json.data as T;
}
