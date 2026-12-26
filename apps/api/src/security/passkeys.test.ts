import { describe, expect, it } from 'vitest';

import { DEFAULT_AUTH_POLICY, hasUsableLoginMethod, loginMethods } from './auth-policy';
import { PASSKEY_CHALLENGE_TTL_MS, PasskeyChallengeStore } from './passkeys';

describe('패스키 챌린지 — 한 번만, 5분, 만든 목적·세션에서만', () => {
  const base = {
    challenge: 'c',
    rpId: 'localhost',
    origin: 'http://localhost',
    userId: null,
    sessionId: null,
  };

  it('한 번 꺼내면 끝, 시간이 지나면 끝', () => {
    let now = 1_000;
    const store = new PasskeyChallengeStore(() => now);
    const a = store.issue({ ...base, purpose: 'login' });
    expect(store.take(a, 'login', null)).toMatchObject({ challenge: 'c' });
    expect(store.take(a, 'login', null)).toBeNull();

    const b = store.issue({ ...base, purpose: 'login' });
    now += PASSKEY_CHALLENGE_TTL_MS - 1;
    const c = store.issue({ ...base, purpose: 'login' });
    now += 1;
    expect(store.take(b, 'login', null)).toBeNull();
    expect(store.take(c, 'login', null)).not.toBeNull();
  });

  it('다른 목적·다른 세션으로는 쓸 수 없고, 잘못 쓰면 그 챌린지는 버린다', () => {
    const store = new PasskeyChallengeStore();
    const session = { userId: 'u1', sessionId: 's1' };
    const login = store.issue({ ...base, purpose: 'login' });
    expect(store.take(login, 'confirm', session)).toBeNull();
    expect(store.take(login, 'login', null)).toBeNull();
    const register = store.issue({ ...base, ...session, purpose: 'register' });
    expect(store.take(register, 'register', { userId: 'u1', sessionId: 's2' })).toBeNull();
    const confirm = store.issue({ ...base, ...session, purpose: 'confirm' });
    expect(store.take(confirm, 'confirm', session)).not.toBeNull();
  });
});

describe('잠김 방지 계산 (loginMethods)', () => {
  const none = { adminsWithPasskey: 0, adminsWithOidc: 0 };
  const one = { adminsWithPasskey: 1, adminsWithOidc: 0 };

  it('패스키는 켜져 있고 등록한 활성 관리자가 있을 때만 쓸 수 있는 방법이다', () => {
    const passkeyOnly = { ...DEFAULT_AUTH_POLICY, passwordLogin: false, passkeyLogin: true };
    expect(hasUsableLoginMethod(passkeyOnly, none)).toBe(false);
    expect(hasUsableLoginMethod(passkeyOnly, one)).toBe(true);
    expect(hasUsableLoginMethod({ ...passkeyOnly, passkeyLogin: false }, one)).toBe(false);
    expect(hasUsableLoginMethod(DEFAULT_AUTH_POLICY, none)).toBe(true);
    expect(DEFAULT_AUTH_POLICY.passkeyLogin).toBe(false);
    expect(loginMethods(passkeyOnly, none)).toMatchObject([
      { id: 'password', enabled: false, usable: true },
      { id: 'passkey', enabled: true, usable: false },
      { id: 'oidc', enabled: false, usable: false },
    ]);
  });
});
