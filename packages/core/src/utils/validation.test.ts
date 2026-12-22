import { describe, expect, it } from "vitest";

import {
  checkNewAdminPin,
  isAdminPinInput,
  isEasyAdminPin,
  isEmail,
  isNonEmpty,
  isStrongPassword,
  isValidAdminPin,
  validatePassword,
} from "./validation";

describe("validation utils", () => {
  it("validates non-empty values", () => {
    expect(isNonEmpty("fieldstack")).toBe(true);
    expect(isNonEmpty("   ")).toBe(false);
  });

  it("validates email format", () => {
    expect(isEmail("user@example.com")).toBe(true);
    expect(isEmail("invalid-email")).toBe(false);
  });

  describe("validatePassword", () => {
    const VALID = "Fieldstack@1234";

    it("accepts a valid password", () => {
      expect(validatePassword(VALID).valid).toBe(true);
      expect(validatePassword(VALID).errors).toHaveLength(0);
    });

    it("rejects password shorter than 12 characters", () => {
      const result = validatePassword("Short@1A");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("12"))).toBe(true);
    });

    it("rejects password longer than 20 characters", () => {
      const result = validatePassword("Fieldstack@123456789012");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("20"))).toBe(true);
    });

    it("rejects password missing uppercase", () => {
      const result = validatePassword("fieldstack@1234");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("대문자"))).toBe(true);
    });

    it("rejects password missing lowercase", () => {
      const result = validatePassword("FIELDSTACK@1234");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("소문자"))).toBe(true);
    });

    it("rejects password missing digits", () => {
      const result = validatePassword("Fieldstack@abcd");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("숫자"))).toBe(true);
    });

    it("rejects password missing special characters", () => {
      const result = validatePassword("Fieldstack1234");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("특수문자"))).toBe(true);
    });

    it("returns multiple errors at once", () => {
      const result = validatePassword("short");
      expect(result.errors.length).toBeGreaterThan(1);
    });
  });

  it("isStrongPassword returns boolean based on validatePassword", () => {
    expect(isStrongPassword("Fieldstack@1234")).toBe(true);
    expect(isStrongPassword("weak")).toBe(false);
  });
});

describe("admin PIN policy", () => {
  it("새 PIN은 숫자 4·5·6자리만", () => {
    expect(isValidAdminPin("1235")).toBe(true);
    expect(isValidAdminPin("12346")).toBe(true);
    expect(isValidAdminPin("135790")).toBe(true);
    expect(isValidAdminPin("123")).toBe(false);
    expect(isValidAdminPin("1234567")).toBe(false);
    expect(isValidAdminPin("12a4")).toBe(false);
    expect(isValidAdminPin(" 1234")).toBe(false);
    expect(isValidAdminPin("")).toBe(false);
  });

  it("확인 입력은 예전 긴 PIN(최대 12자리)도 받지만 숫자만", () => {
    expect(isAdminPinInput("1234")).toBe(true);
    expect(isAdminPinInput("123456789012")).toBe(true);
    expect(isAdminPinInput("123")).toBe(false);
    expect(isAdminPinInput("1234567890123")).toBe(false);
    expect(isAdminPinInput("abcd")).toBe(false);
  });

  it.each([
    // 반복
    "1111", "0000", "00000", "77777", "999999", "333333",
    // 오름
    "0123", "1234", "6789", "23456", "56789", "012345", "456789",
    // 내림
    "4321", "9876", "3210", "98765", "54321", "987654", "543210",
  ])("쉬운 PIN %s는 막는다", (pin) => {
    expect(isEasyAdminPin(pin)).toBe(true);
    expect(checkNewAdminPin(pin)).toBe("easy");
  });

  it.each([
    "1235", "1212", "9012", "8901", "7890", "2109", "1098", "135790", "112233", "123465", "4826", "11112",
  ])("%s는 쉬운 PIN이 아니다 (9→0 넘어감은 연속으로 안 봄)", (pin) => {
    expect(isEasyAdminPin(pin)).toBe(false);
    expect(checkNewAdminPin(pin)).toBeNull();
  });

  it("자릿수가 틀리면 format, 숫자가 아니면 쉬운 PIN 판단도 하지 않음", () => {
    expect(checkNewAdminPin("123")).toBe("format");
    expect(checkNewAdminPin("1234567")).toBe("format");
    expect(checkNewAdminPin("11a1")).toBe("format");
    expect(isEasyAdminPin("abcd")).toBe(false);
    expect(isEasyAdminPin("")).toBe(false);
  });

  it("확인 입력 검사는 쉬운 PIN도 그대로 받는다 (이미 정한 PIN)", () => {
    for (const pin of ["1111", "1234", "4321", "999999"]) expect(isAdminPinInput(pin)).toBe(true);
  });
});
