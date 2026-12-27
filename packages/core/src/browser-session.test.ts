import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiFetch, setSessionExpiredHandler } from './browser-fetch.js';
import { authSession } from './browser-session.js';

// "로그인 상태 유지": 끄면 이 탭(sessionStorage)에만, 켜면 이 브라우저(localStorage)에 둔다.

function fakeStorage(): Storage & { keys(): string[] } {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: () => null,
    get length() {
      return map.size;
    },
    keys: () => [...map.keys()],
  };
}

const T1 = { accessToken: 'a1', refreshToken: 'r1' };
const T2 = { accessToken: 'a2', refreshToken: 'r2' };
let tab: ReturnType<typeof fakeStorage>;
let browser: ReturnType<typeof fakeStorage>;

beforeEach(() => {
  tab = fakeStorage();
  browser = fakeStorage();
  vi.stubGlobal('sessionStorage', tab);
  vi.stubGlobal('localStorage', browser);
  vi.stubGlobal('navigator', {});
});
afterEach(() => {
  setSessionExpiredHandler(null);
  vi.unstubAllGlobals();
});

describe('authSession', () => {
  it('끄면 이 탭에만, 켜면 이 브라우저에 둔다', () => {
    authSession.start(T1, false);
    authSession.set('fs_auth', 'true');
    expect(tab.keys()).toHaveLength(3);
    expect(browser.keys()).toEqual([]);

    authSession.start(T2, true);
    authSession.set('fs_auth', 'true');
    expect(tab.keys()).toEqual([]);
    expect(browser.keys()).toHaveLength(3);
    // 탭을 새로 열어도(탭 저장소가 비어도) 이어진다
    vi.stubGlobal('sessionStorage', fakeStorage());
    expect(authSession.get('fs_token')).toBe('a2');
  });

  it('같은 로그인을 이어받으면 이 탭의 예전 값을 버리고, 다른 탭이 쓰는 토큰은 지우지 않고 덮어쓴다', () => {
    authSession.start(T1, false);
    authSession.set('fs_admin', 'true');
    authSession.resume(T2, false);
    expect(authSession.get('fs_refresh')).toBe('r2');
    expect(authSession.get('fs_admin')).toBeNull();

    authSession.end();
    authSession.start(T1, true);
    const removed = vi.spyOn(browser, 'removeItem');
    authSession.resume(T2, true);
    expect(removed).not.toHaveBeenCalled();
    expect(browser.getItem('fs_token')).toBe('a2');
    expect(tab.keys()).toEqual([]);
  });

  it('로그아웃하면 두 곳 모두 지우고, 다른 값(언어 등)은 그대로', () => {
    browser.setItem('fs_language', 'ko');
    authSession.start(T1, true);
    authSession.start(T2, false);
    expect(authSession.accessTokens().sort()).toEqual(['a1', 'a2']);
    authSession.end();
    expect(tab.keys()).toEqual([]);
    expect(browser.keys()).toEqual(['fs_language']);
  });
});

describe('apiFetch — 토큰 갱신', () => {
  /** 401을 한 번 받은 뒤 /auth/refresh에 refresh로 답하는 서버 */
  function server(refresh: () => Response | Promise<Response>) {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      urls.push(url);
      if (url === '/auth/refresh') return refresh();
      const auth = new Headers(init.headers).get('Authorization');
      return new Response('{}', { status: auth === 'Bearer a2' ? 200 : 401 });
    });
    return urls;
  }
  const renewed = () => new Response(JSON.stringify({ success: true, data: T2 }), { status: 200 });

  it('새 토큰을 원래 있던 곳에 다시 둔다 (유지 → 이 브라우저)', async () => {
    authSession.start(T1, true);
    server(renewed);
    expect((await apiFetch('/x')).status).toBe(200);
    expect(browser.getItem('fs_refresh')).toBe('r2');
    expect(tab.keys()).toEqual([]);
  });

  it('서버 오류나 연결 실패로는 로그아웃시키지 않는다', async () => {
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    authSession.start(T1, true);
    server(() => new Response('{}', { status: 500 }));
    expect((await apiFetch('/x')).status).toBe(401);
    server(() => Promise.reject(new TypeError('network')));
    expect((await apiFetch('/x')).status).toBe(401);
    expect(expired).not.toHaveBeenCalled();
    expect(authSession.get('fs_refresh')).toBe('r1');
  });

  it('다른 탭이 먼저 토큰을 바꿨으면 그것을 쓴다', async () => {
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    authSession.start(T1, true);
    server(() => {
      browser.setItem('fs_token', 'a2');
      browser.setItem('fs_refresh', 'r2');
      return new Response('{}', { status: 401 });
    });
    expect((await apiFetch('/x')).status).toBe(200);
    expect(expired).not.toHaveBeenCalled();
  });

  it('로그인이 끝났으면 알린다', async () => {
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    vi.stubGlobal('navigator', { locks: { request: (_n: string, cb: () => unknown) => cb() } });
    authSession.start(T1, false);
    server(() => new Response('{}', { status: 401 }));
    expect((await apiFetch('/x')).status).toBe(401);
    expect(expired).toHaveBeenCalledTimes(1);
  });
});
