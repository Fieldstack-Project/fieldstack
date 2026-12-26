// ── 비밀값이 새지 않았는지 글자로 찾기 전에: 우연히 겹칠 수 있는 것 빼기 ──────────────
//
// PIN(예: 4826) 같은 짧은 숫자는 매번 새로 만드는 id나 시험 서버의 포트 번호에 우연히 들어 있을 수 있다
// (id 60개면 약 3%). 그런 칸만 가리고, 나머지 글자는 그대로 두어 진짜로 샌 값은 찾아낸다.

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LOCAL_PORT = /(127\.0\.0\.1|localhost|\[::1\]):\d+/g;

export function withoutRandomIds(text: string): string {
  return text.replace(UUID, '<id>').replace(LOCAL_PORT, '$1:<port>');
}
