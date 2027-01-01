// 자리 표시 검사. 앱은 i18next 의 {{name}} 을 쓴다.
// {name}·{{name} 처럼 잘못 적은 것과 <strong> 같은 태그, $t(다른.키) 도 함께 비교해 실수를 잡는다.

const TOKENS = /\$t\([^)]*\)|<\/?[a-z][a-z0-9]*\s*\/?>|\{+[^{}]*\}+|[{}]/g;

/** 문구 안의 자리 표시 (겹친 것은 하나로, 순서는 보지 않음 — 말마다 어순이 다름) @param {string} text */
export function placeholders(text) {
  const found = (text.match(TOKENS) ?? []).map((t) => t.replace(/\s+/g, ''));
  return [...new Set(found)].sort();
}

/** @param {string} base @param {string} other */
export function samePlaceholders(base, other) {
  return placeholders(base).join('\n') === placeholders(other).join('\n');
}
