import { describe, expect, it } from "vitest";

import { passwordMatchState } from "../src/lib/passwordMatch";

// 비밀번호 확인 칸: 입력하는 동안 일치 ✓ / 다름 (F5 후속)

describe("비밀번호 확인 일치 표시", () => {
  it("확인 칸이 비어 있으면 표시하지 않음", () => {
    expect(passwordMatchState("", "")).toBe("empty");
    expect(passwordMatchState("Fake-Password-1", "")).toBe("empty");
  });

  it("입력하는 동안 글자마다 다시 판단", () => {
    const pw = "Fake-Password-1";
    expect(passwordMatchState(pw, "F")).toBe("mismatch");
    expect(passwordMatchState(pw, "Fake-Password-")).toBe("mismatch");
    expect(passwordMatchState(pw, "Fake-Password-1")).toBe("match");
    expect(passwordMatchState(pw, "Fake-Password-12")).toBe("mismatch");
  });

  it("대소문자·공백도 다르면 다름", () => {
    expect(passwordMatchState("Abc-12345678", "abc-12345678")).toBe("mismatch");
    expect(passwordMatchState("Abc-12345678", "Abc-12345678 ")).toBe("mismatch");
    // 위 비밀번호를 지우면 다시 다름
    expect(passwordMatchState("", "x")).toBe("mismatch");
  });
});
