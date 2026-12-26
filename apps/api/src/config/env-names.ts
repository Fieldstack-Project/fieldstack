// ── 환경변수 이름 (새 이름과 예전 이름) ─────────────────────────────
//
// `.env` 목록을 정리하면서 이름이 바뀐 것들 (결정 #19 바뀜, 2026-12-26).
// 예전 이름도 계속 읽는다. 둘 다 있으면 새 이름이 먼저다. 빈 값은 지정하지 않은 것으로 본다.

export const APP_URL_ENV = 'APP_URL';
export const TRUST_PROXY_ENV = 'TRUST_PROXY';
export const ENCRYPTION_KEY_ENV = 'ENCRYPTION_KEY';

/** 새 이름 → 예전 이름 */
export const LEGACY_ENV_NAMES = {
  [APP_URL_ENV]: 'PUBLIC_URL',
  [TRUST_PROXY_ENV]: 'FIELDSTACK_TRUST_PROXY',
  [ENCRYPTION_KEY_ENV]: 'FIELDSTACK_SECRET_KEY',
} as const;

export type RenamedEnv = keyof typeof LEGACY_ENV_NAMES;

/** 빈 값(공백만 있는 값 포함)은 지정하지 않은 것 */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  return v !== undefined && v.trim() !== '' ? v : undefined;
}

/** 이름이 바뀐 값 읽기. `name`은 실제로 값을 준 이름 (없으면 새 이름) */
export function renamedEnvValue(env: NodeJS.ProcessEnv, name: RenamedEnv): { value: string | undefined; name: string } {
  const value = envValue(env, name);
  if (value !== undefined) return { value, name };
  const legacy = LEGACY_ENV_NAMES[name];
  const old = envValue(env, legacy);
  return old !== undefined ? { value: old, name: legacy } : { value: undefined, name };
}

/** 예전 이름을 쓰고 있으면 시작 로그에 한 번 보일 안내 (값은 넣지 않는다) */
export function legacyEnvNotices(env: NodeJS.ProcessEnv): string[] {
  const notices: string[] = [];
  for (const [name, legacy] of Object.entries(LEGACY_ENV_NAMES)) {
    if (envValue(env, legacy) === undefined) continue;
    notices.push(
      envValue(env, name) === undefined
        ? `${legacy}는 예전 이름입니다. 지금은 그대로 읽지만 ${name}로 바꿔 적어 주세요 (값은 같음).`
        : `${name}와 예전 이름 ${legacy}가 둘 다 있어 ${name}를 씁니다. ${legacy} 줄은 지워도 됩니다.`,
    );
  }
  return notices;
}
