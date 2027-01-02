/**
 * Fieldstack 브라우저 인증 유틸리티
 *
 * apiFetch  — 인증 토큰 자동 첨부 + 만료 시 자동 갱신 (raw Response 반환)
 * apiCall   — apiFetch + Fieldstack JSON 응답({ success, data, error }) 파싱
 *
 * 사용법:
 *   import { apiFetch, apiCall, setSessionExpiredHandler } from '@fieldstack/core/browser';
 */
import { authSession, FS_REFRESH, FS_TOKEN } from './browser-session.js';

// ── 서버에 닿지 못했을 때 ───────────────────────────────────────────
// 인터넷이 끊겼거나 서버가 꺼져 있으면 브라우저는 "Failed to fetch" 같은 영어 문장을 준다. 화면들이 오류 문장을
// 그대로 보여 주므로, 여기서 앱이 등록한 문구(언어 파일)로 바꿔 던진다.

/** 서버에 닿지 못함 (오프라인, 서버 꺼짐, 앞단 프록시만 답함). message 는 사용자에게 보여 줄 문장 */
export class NetworkError extends Error {
  override readonly name = 'NetworkError';
}

let networkErrorText = (): string => '서버에 연결하지 못했습니다.';

/** 서버에 닿지 못했을 때 보여 줄 문장 등록 (앱이 켜질 때 한 번 — 언어가 바뀌어도 부를 때마다 읽는다) */
export function setNetworkErrorText(text: () => string): void {
  networkErrorText = text;
}

/** 서버와 주고받는 일 하나를 하고, 실패하면 NetworkError 로 바꾼다. 일부러 멈춘 것(AbortError)은 그대로 */
export async function reachServer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new NetworkError(networkErrorText(), { cause: err });
  }
}

/**
 * 서버 답의 error → 사람이 읽을 문장.
 * 입력 확인(zod)에 걸리면 글자가 아니라 { formErrors, fieldErrors } 나 이유 목록(JSON 글)이 온다 — 그대로 보이면
 * "[object Object]"가 된다.
 */
export function apiErrorText(error: unknown, fallback: string): string {
  const join = (list: unknown[]): string =>
    [...new Set(list.filter((m): m is string => typeof m === 'string' && m !== ''))].join(' ');
  if (typeof error === 'string') {
    if (!error.startsWith('[')) return error || fallback;
    try {
      const issues = JSON.parse(error) as unknown;
      return (Array.isArray(issues) && join(issues.map((i: { message?: unknown } | null) => i?.message))) || error;
    } catch {
      return error;
    }
  }
  if (typeof error !== 'object' || error === null) return fallback;
  const { formErrors, fieldErrors } = error as { formErrors?: unknown; fieldErrors?: unknown };
  return join([formErrors, ...Object.values(fieldErrors ?? {})].flat()) || fallback;
}

/** 앱이 꺼져 있어 앞단 프록시(Cloudflare 등)가 대신 답한 것. 앱의 502·503 은 JSON 이다 */
function fromProxyOnly(res: Response): boolean {
  const gateway = (res.status >= 502 && res.status <= 504) || (res.status >= 520 && res.status <= 530);
  return gateway && !(res.headers.get('content-type') ?? '').includes('json');
}

async function send(input: string, init: RequestInit): Promise<Response> {
  const res = await reachServer(() => fetch(input, init));
  if (fromProxyOnly(res)) throw new NetworkError(networkErrorText());
  return res;
}

type SessionExpiredHandler = () => void;
let sessionExpiredHandler: SessionExpiredHandler | null = null;

/** 로그인 성공 시 호출 — 세션 만료(리프레시 실패) 시 실행할 콜백 등록 */
export function setSessionExpiredHandler(cb: SessionExpiredHandler | null): void {
  sessionExpiredHandler = cb;
}

/** 새 access 토큰, 'expired'(로그인이 끝남), 'unavailable'(서버에 물어보지 못함 — 로그인은 그대로 둔다) */
type RefreshResult = { token: string } | 'expired' | 'unavailable';

const REFRESH_LOCK = 'fs-auth-refresh';
const OTHER_TAB_WAIT_MS = 2_000;
const OTHER_TAB_POLL_MS = 100;

/** 다른 요청이나 다른 탭이 이미 새 토큰을 받아 두었으면 그것 */
function renewedToken(failedToken: string): string | null {
  const token = authSession.get(FS_TOKEN);
  return token && token !== failedToken ? token : null;
}

async function requestRefresh(failedToken: string, exclusive: boolean): Promise<RefreshResult> {
  const ready = renewedToken(failedToken);
  if (ready) return { token: ready };
  const refreshToken = authSession.get(FS_REFRESH);
  if (!refreshToken) return 'expired';

  let res: Response;
  try {
    res = await fetch('/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    type RefreshResp = {
      success: boolean;
      data?: { accessToken: string; refreshToken: string };
    };
    const json = (await res.json()) as RefreshResp;
    if (res.ok && json.success && json.data) {
      authSession.renew(refreshToken, json.data);
      return { token: json.data.accessToken };
    }
  } catch {
    return 'unavailable';
  }
  if (res.status !== 401 && res.status !== 400) return 'unavailable';

  if (exclusive) return 'expired';
  // 같은 로그인을 쓰는 다른 탭이 한발 먼저 토큰을 바꿨을 수 있다 (http로 열면 브라우저 잠금을 쓸 수 없음)
  const until = Date.now() + OTHER_TAB_WAIT_MS;
  while (authSession.get(FS_REFRESH) !== null && Date.now() < until) {
    const renewed = renewedToken(failedToken);
    if (renewed) return { token: renewed };
    await new Promise((resolve) => setTimeout(resolve, OTHER_TAB_POLL_MS));
  }
  return 'expired';
}

// 동시 다발 401에 대해 refresh 요청을 한 번만 보내도록 직렬화 (탭 안: inflight, 탭끼리: 브라우저 잠금)
let inflightRefresh: Promise<RefreshResult> | null = null;

function tryRefresh(failedToken: string): Promise<RefreshResult> {
  if (inflightRefresh) return inflightRefresh;
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const run = async (): Promise<RefreshResult> =>
    locks
      ? await locks.request(REFRESH_LOCK, () => requestRefresh(failedToken, true))
      : await requestRefresh(failedToken, false);
  const job = run().finally(() => {
    inflightRefresh = null;
  });
  inflightRefresh = job;
  return job;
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
  const token = authSession.get(FS_TOKEN) ?? '';
  const res = await send(input, buildInit(init, token));

  if (res.status !== 401) return res;

  const refreshed = await tryRefresh(token);
  if (refreshed === 'unavailable') return res;
  if (refreshed === 'expired') {
    pinGrant = null;
    sessionExpiredHandler?.();
    return res;
  }

  return send(input, buildInit(init, refreshed.token));
}

/**
 * 인증이 필요한 API 요청에 사용하는 fetch 래퍼.
 * - 로그인 정보(browser-session.ts)의 토큰을 Authorization 헤더에 자동 첨부한다.
 * - 401 응답 시 리프레시 토큰으로 갱신한 뒤 원본 요청을 한 번 재시도한다.
 * - 로그인이 끝났으면 setSessionExpiredHandler()로 등록된 콜백을 호출하고
 *   원래 401 Response를 그대로 반환한다. 서버에 닿지 못했거나 서버 오류면 로그아웃시키지 않고 401만 돌려준다.
 * - 관리자 PIN이 필요하다는 403이면 PIN 창을 띄우고, 맞히면 한 번 다시 보낸다.
 *   취소하면 403 Response를 그대로 반환한다.
 * - 2단계 인증 등록이 먼저 필요하다는 403이면 등록된 함수를 부른다.
 * - 서버에 닿지 못하면 NetworkError(사용자에게 보여 줄 문장)를 던진다.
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
  const text = await reachServer(() => res.text());
  if (!text) return undefined as T;
  const json = JSON.parse(text) as { success: boolean; data?: T; error?: unknown };
  if (!json.success) throw new Error(apiErrorText(json.error, 'API error'));
  return json.data as T;
}
