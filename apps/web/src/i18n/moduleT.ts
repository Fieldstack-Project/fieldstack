import i18n from './index';

export type ModuleT = (key: string, options?: Record<string, unknown>) => string;

/**
 * 모듈 네임스페이스로 번역하는 함수를 만든다. 화면 밖 코드(이름표·오류 문장)에서도 쓸 수 있다.
 * 키를 못 찾으면 공통(common) 키를 찾는다 — 모듈 키가 먼저.
 * 언어를 바꾸면 모듈 첫 화면이 `useTranslation(모듈)`로 다시 그려지면서 새 문장이 나온다.
 */
export function moduleT(ns: string): ModuleT {
  return (key, options) => i18n.t(key, { ns: [ns, 'common'], ...options });
}

/**
 * `{ 값: 이름표 }` 객체를 만든다. 읽을 때마다 지금 언어로 번역한다(`STATUS_LABEL[s]`, `Object.entries` 그대로 동작).
 */
export function translatedLabels<K extends string>(
  t: ModuleT,
  prefix: string,
  keys: readonly K[],
): Record<K, string> {
  const out = {} as Record<K, string>;
  for (const k of keys) {
    Object.defineProperty(out, k, { enumerable: true, get: () => t(`${prefix}.${k}`) });
  }
  return out;
}
