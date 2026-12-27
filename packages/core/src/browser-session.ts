/**
 * 로그인 정보를 이 브라우저 어디에 둘지 (로그인 화면의 "로그인 상태 유지").
 *
 *   꺼짐: sessionStorage — 이 탭에서만, 탭을 닫으면 사라진다
 *   켜짐: localStorage   — 탭·브라우저를 닫아도 남고, 이 브라우저의 다른 탭도 함께 쓴다
 *
 * 화면은 sessionStorage·localStorage를 직접 쓰지 않고 authSession을 거친다.
 * 이 탭에만 로그인한 것이 있으면 그것이 먼저다.
 */

/** 인증 토큰 키 */
export const FS_TOKEN = 'fs_token';
/** 리프레시 토큰 키 */
export const FS_REFRESH = 'fs_refresh';

/** 로그인 하나에 딸린 값들 — 로그아웃하면 모두 지운다 */
const SESSION_KEYS = [
  FS_TOKEN,
  FS_REFRESH,
  'fs_auth',
  'fs_admin',
  'fs_email',
  'fs_must_change_pw',
  'fs_mfa_setup',
] as const;
export type AuthSessionKey = (typeof SESSION_KEYS)[number];

type Area = 'tab' | 'browser';

function storageOf(area: Area): Storage | null {
  try {
    return (area === 'tab' ? globalThis.sessionStorage : globalThis.localStorage) ?? null;
  } catch {
    return null; // 저장소를 막아 둔 브라우저
  }
}

function read(area: Area, key: AuthSessionKey): string | null {
  try {
    return storageOf(area)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function clear(area: Area): void {
  for (const key of SESSION_KEYS) {
    try {
      storageOf(area)?.removeItem(key);
    } catch {
      /* 무시 */
    }
  }
}

function activeArea(): Area {
  if (read('tab', FS_TOKEN) !== null) return 'tab';
  return read('browser', FS_TOKEN) !== null ? 'browser' : 'tab';
}

function write(area: Area, key: AuthSessionKey, value: string): void {
  try {
    storageOf(area)?.setItem(key, value);
  } catch {
    /* 저장하지 못해도(공간 부족 등) 화면은 계속 */
  }
}

export const authSession = {
  get(key: AuthSessionKey): string | null {
    return read(activeArea(), key);
  },

  set(key: AuthSessionKey, value: string): void {
    write(activeArea(), key, value);
  },

  remove(key: AuthSessionKey): void {
    try {
      storageOf(activeArea())?.removeItem(key);
    } catch {
      /* 무시 */
    }
  },

  /** 로그인 직후: 새 토큰을 넣고 어디에 둘지 정한다. 이 탭의 앞선 로그인은 지운다 */
  start(tokens: { accessToken: string; refreshToken: string }, remember: boolean): void {
    clear('tab');
    if (remember) clear('browser');
    const area: Area = remember ? 'browser' : 'tab';
    write(area, FS_TOKEN, tokens.accessToken);
    write(area, FS_REFRESH, tokens.refreshToken);
  },

  /**
   * 같은 로그인을 서버가 새 토큰으로 돌려줬을 때 (싱글 사인온 연결에서 돌아옴). 이 탭에 남은 값은 예전 것일 수 있어 모두 버린다.
   * 이 브라우저의 토큰은 지우지 않고 덮어쓴다 — 잠깐이라도 지우면 다른 탭이 로그아웃으로 안다.
   */
  resume(tokens: { accessToken: string; refreshToken: string }, remember: boolean): void {
    clear('tab');
    const area: Area = remember ? 'browser' : 'tab';
    write(area, FS_TOKEN, tokens.accessToken);
    write(area, FS_REFRESH, tokens.refreshToken);
  },

  /** 토큰을 새것으로 바꿀 때 (같은 로그인). 그사이 로그아웃했으면 되살리지 않는다 */
  renew(previousRefresh: string, tokens: { accessToken: string; refreshToken: string }): void {
    for (const area of ['tab', 'browser'] as const) {
      if (read(area, FS_REFRESH) !== previousRefresh) continue;
      write(area, FS_TOKEN, tokens.accessToken);
      write(area, FS_REFRESH, tokens.refreshToken);
    }
  },

  /** 이 브라우저에 남은 로그인의 access 토큰 모두 (로그아웃 때 서버에서도 끊으려고) */
  accessTokens(): string[] {
    const tokens = [read('tab', FS_TOKEN), read('browser', FS_TOKEN)];
    return [...new Set(tokens.filter((t): t is string => t !== null && t !== ''))];
  },

  /** 로그아웃: 이 탭과 이 브라우저에 남은 로그인을 모두 지운다 */
  end(): void {
    clear('tab');
    clear('browser');
  },

  /** 다른 탭에서 로그아웃해 이 탭의 로그인도 사라졌을 때 부른다. 돌려준 함수를 부르면 그만 본다 */
  onEndedElsewhere(cb: () => void): () => void {
    const handler = (e: StorageEvent) => {
      const removed = (e.key === FS_TOKEN && e.newValue === null) || e.key === null;
      if (removed && read('tab', FS_TOKEN) === null && read('browser', FS_TOKEN) === null) cb();
    };
    window.addEventListener('storage', handler);
    return () => window.removeEventListener('storage', handler);
  },
};
