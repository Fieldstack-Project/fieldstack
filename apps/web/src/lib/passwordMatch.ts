// 비밀번호 확인 칸: 입력하는 동안 위 비밀번호와 같은지 (F5 후속).
// empty = 확인 칸이 비어 있음(아무것도 표시하지 않음), match = 같음, mismatch = 다름

export type PasswordMatchState = "empty" | "match" | "mismatch";

export function passwordMatchState(password: string, confirm: string): PasswordMatchState {
  if (confirm.length === 0) return "empty";
  return confirm === password ? "match" : "mismatch";
}
