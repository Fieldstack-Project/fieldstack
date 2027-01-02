import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  apiCall,
  apiErrorText,
  apiFetch,
  clearAdminPinGrant,
  getAdminPinGrant,
  NetworkError,
  setAdminPinPromptHandler,
  setMfaSetupRequiredHandler,
  setNetworkErrorText,
} from './browser-fetch.js';

// 브라우저 apiFetch의 관리자 PIN 흐름 (5부 F5 ④):
// 서버가 403 + x-admin-pin: required → PIN 창 → 맞히면 확인 토큰을 붙여 한 번 다시 보냄.

type Call = { url: string; headers: Headers };

function pinRequired(pinSet = true): Response {
  return new Response(JSON.stringify({ success: false, code: 'PIN_REQUIRED' }), {
    status: 403,
    headers: { 'x-admin-pin': 'required', 'x-admin-pin-set': String(pinSet) },
  });
}

function ok(extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ success: true, data: {} }), { status: 200, headers: extra });
}

describe('apiFetch — 관리자 PIN 확인', () => {
  const calls: Call[] = [];
  let responses: Array<() => Response>;

  beforeEach(() => {
    calls.length = 0;
    clearAdminPinGrant();
    const store = new Map<string, string>([['fs_token', 'access-1']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      calls.push({ url, headers: new Headers(init.headers) });
      const next = responses.shift();
      if (!next) throw new Error('응답 준비 안 됨');
      return next();
    });
  });

  afterEach(() => {
    setAdminPinPromptHandler(null);
    setMfaSetupRequiredHandler(null);
    vi.unstubAllGlobals();
  });

  it('PIN이 필요하면 창을 띄우고, 맞힌 토큰을 붙여 한 번 다시 보낸다', async () => {
    const expiresAt = Date.now() + 5 * 60_000;
    let asked: { pinSet: boolean } | null = null;
    setAdminPinPromptHandler(async (info) => {
      asked = info;
      // PIN 창이 /admin/pin/verify를 부른 것처럼 — 응답 헤더로 토큰을 받는다
      await apiFetch('/admin/pin/verify', { method: 'POST' });
      return true;
    });
    responses = [
      () => pinRequired(),
      () => ok({ 'x-admin-pin-token': 'grant-1', 'x-admin-pin-expires': String(expiresAt) }),
      () => ok(),
    ];

    const res = await apiFetch('/admin/users/u1', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(asked).toEqual({ pinSet: true });
    expect(calls.map((c) => c.url)).toEqual(['/admin/users/u1', '/admin/pin/verify', '/admin/users/u1']);
    expect(calls[0]?.headers.get('X-Admin-Pin-Token')).toBeNull();
    expect(calls[2]?.headers.get('X-Admin-Pin-Token')).toBe('grant-1');
    expect(calls[2]?.headers.get('Authorization')).toBe('Bearer access-1');
    expect(getAdminPinGrant()).toEqual({ token: 'grant-1', expiresAt });
  });

  it('PIN 창을 닫으면 다시 보내지 않고 403을 그대로 돌려준다', async () => {
    setAdminPinPromptHandler(async () => false);
    responses = [() => pinRequired(false)];
    const res = await apiFetch('/admin/factory-reset', { method: 'POST' });
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(1);
  });

  it('PIN을 아직 정하지 않았으면 pinSet=false로 알려 준다 (정하기 창)', async () => {
    let asked: { pinSet: boolean } | null = null;
    setAdminPinPromptHandler(async (info) => {
      asked = info;
      return false;
    });
    responses = [() => pinRequired(false)];
    await apiFetch('/admin/security', { method: 'PUT' });
    expect(asked).toEqual({ pinSet: false });
  });

  it('끝난 토큰은 붙이지 않고, 로그아웃(clear)하면 지운다', async () => {
    responses = [
      () => ok({ 'x-admin-pin-token': 'old', 'x-admin-pin-expires': String(Date.now() - 1) }),
      () => ok(),
    ];
    await apiFetch('/admin/pin/verify', { method: 'POST' });
    await apiFetch('/admin/users');
    expect(calls[1]?.headers.get('X-Admin-Pin-Token')).toBeNull();

    responses = [() => ok({ 'x-admin-pin-token': 'fresh', 'x-admin-pin-expires': String(Date.now() + 60_000) })];
    await apiFetch('/admin/pin/verify', { method: 'POST' });
    expect(getAdminPinGrant()?.token).toBe('fresh');
    clearAdminPinGrant();
    expect(getAdminPinGrant()).toBeNull();
  });

  it('여러 요청이 동시에 PIN을 요구해도 창은 한 번만 뜬다', async () => {
    let prompts = 0;
    setAdminPinPromptHandler(async () => {
      prompts += 1;
      return false;
    });
    responses = [() => pinRequired(), () => pinRequired()];
    await Promise.all([apiFetch('/a', { method: 'POST' }), apiFetch('/b', { method: 'POST' })]);
    expect(prompts).toBe(1);
  });

  it('2단계 인증 등록이 먼저 필요하다는 403이면 등록 화면 함수를 부른다', async () => {
    let called = 0;
    setMfaSetupRequiredHandler(() => {
      called += 1;
    });
    responses = [
      () =>
        new Response(JSON.stringify({ success: false, code: 'MFA_SETUP_REQUIRED' }), {
          status: 403,
          headers: { 'x-mfa-setup': 'required' },
        }),
    ];
    const res = await apiFetch('/core/notifications/unread-count');
    expect(res.status).toBe(403);
    expect(called).toBe(1);
  });
});

describe('서버에 닿지 못했을 때', () => {
  let reply: () => Promise<Response>;

  beforeEach(() => {
    vi.stubGlobal('fetch', () => reply());
    setNetworkErrorText(() => '서버 연결에 실패했습니다.');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('브라우저의 영어 문장 대신 등록한 문구를 던진다', async () => {
    reply = () => Promise.reject(new TypeError('Failed to fetch'));
    for (const call of [() => apiFetch('/api/x'), () => apiCall('/api/x')]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect((err as Error).message).toBe('서버 연결에 실패했습니다.');
    }
  });

  it('문구는 부를 때마다 읽는다 (언어를 바꾼 뒤에도 맞게)', async () => {
    reply = () => Promise.reject(new TypeError('Failed to fetch'));
    setNetworkErrorText(() => 'Could not reach the server.');
    await expect(apiCall('/api/x')).rejects.toThrow('Could not reach the server.');
  });

  it('답을 받다가 끊겨도 같은 문구', async () => {
    reply = async () =>
      new Response(new ReadableStream({ start: (c) => c.error(new TypeError('network error')) }), { status: 200 });
    await expect(apiCall('/api/x')).rejects.toThrow('서버 연결에 실패했습니다.');
  });

  it('앱이 꺼져 앞단 프록시가 HTML 로 답한 것도 같은 문구', async () => {
    for (const status of [502, 503, 504, 530]) {
      reply = async () => new Response('<html>Bad gateway</html>', { status, headers: { 'content-type': 'text/html' } });
      await expect(apiCall('/api/x')).rejects.toBeInstanceOf(NetworkError);
    }
  });

  it('앱이 JSON 으로 답한 503 과 일부러 멈춘 요청은 그대로 둔다', async () => {
    reply = async () =>
      new Response(JSON.stringify({ success: false, error: '저장소에 연결할 수 없습니다.' }), {
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    expect((await apiFetch('/api/x')).status).toBe(503);
    await expect(apiCall('/api/x')).rejects.toThrow('저장소에 연결할 수 없습니다.');
    reply = () => Promise.reject(new DOMException('aborted', 'AbortError'));
    await expect(apiFetch('/api/x')).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('서버 오류 문장', () => {
  it('입력 확인 오류를 "[object Object]"가 아니라 이유로 보여 준다', () => {
    const flat = { formErrors: [], fieldErrors: { amount: ['금액은 0보다 커야 합니다'], settledAmount: ['금액은 0보다 커야 합니다'], date: undefined } };
    expect(apiErrorText(flat, '실패')).toBe('금액은 0보다 커야 합니다');
    expect(apiErrorText(JSON.stringify([{ path: ['entryId'], message: '거래를 고르세요.' }]), '실패')).toBe('거래를 고르세요.');
  });

  it('글자는 그대로, 알 수 없는 것은 정해 준 문장', () => {
    expect(apiErrorText('권한이 없습니다.', '실패')).toBe('권한이 없습니다.');
    expect(apiErrorText('[가계부] 오류', '실패')).toBe('[가계부] 오류');
    for (const e of [undefined, null, {}, '']) expect(apiErrorText(e, '실패')).toBe('실패');
  });
});
