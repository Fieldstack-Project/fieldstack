import { describe, expect, it } from "vitest";

import {
  checkNewAdminPin,
  isAdminPinInput,
  isEasyAdminPin,
  isEmail,
  isNonEmpty,
  isStrongPassword,
  isValidAdminPin,
  PASSWORD_POLICY,
  PASSWORD_RULES,
  passwordProblems,
  passwordRuleStates,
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

  describe("validatePassword (12~128자, 대·소문자·숫자·특수문자, 반복·흔한 비밀번호 거부)", () => {
    const VALID = "Fieldstack@1234";
    // 각 종류를 하나씩 채운 뒤 길이를 맞춘 비밀번호
    const ofLength = (n: number): string => "Aa1!" + "x".repeat(n - 4);

    it("규칙을 모두 통과하면 valid, 이유 없음", () => {
      expect(validatePassword(VALID)).toEqual({ valid: true, problems: [], errors: [] });
      expect(PASSWORD_POLICY).toEqual({ minLength: 12, maxLength: 128 });
    });

    it("경계: 11자 거절, 12자 통과, 128자 통과, 129자 거절", () => {
      expect(passwordProblems(ofLength(11))).toEqual(["tooShort"]);
      expect(passwordProblems(ofLength(12))).toEqual([]);
      expect(passwordProblems(ofLength(128))).toEqual([]);
      expect(passwordProblems(ofLength(129))).toEqual(["tooLong"]);
      // 예전 최대 20자는 없어짐
      expect(validatePassword("Fieldstack@123456789012").valid).toBe(true);
    });

    it("글자 수는 유니코드 글자 단위 (이모지 하나 = 1자)", () => {
      expect(passwordProblems("Aa1!😀😀😀😀😀😀😀")).toEqual(["tooShort"]); // 11자 (UTF-16으로는 18)
      expect(passwordProblems("Aa1!😀😀😀😀😀😀😀😀")).toEqual([]); // 12자
    });

    it("각 종류가 빠지면 그 이유 코드", () => {
      expect(passwordProblems("fieldstack@1234")).toEqual(["noUpper"]);
      expect(passwordProblems("FIELDSTACK@1234")).toEqual(["noLower"]);
      expect(passwordProblems("Fieldstack@abcd")).toEqual(["noDigit"]);
      expect(passwordProblems("Fieldstack12345")).toEqual(["noSpecial"]);
      expect(validatePassword("fieldstack@1234").errors).toEqual(["영어 대문자를 포함해야 합니다."]);
    });

    it("같은 글자만 반복하면 거절", () => {
      expect(passwordProblems("aaaaaaaaaaaa")).toEqual(["repetitive", "noUpper", "noDigit", "noSpecial"]);
      expect(passwordProblems("!!!!!!!!!!!!!")).toContain("repetitive");
      expect(passwordProblems("😀😀😀😀😀😀😀😀😀😀😀😀")).toContain("repetitive");
      expect(passwordProblems("Aaaaaaaaaaa1!")).not.toContain("repetitive");
    });

    it("흔한 비밀번호는 대소문자와 관계없이 거절 (규칙은 모두 통과해도)", () => {
      expect(passwordProblems("Password123!")).toEqual(["common"]);
      expect(passwordProblems("PASSWORD123!a")).not.toContain("common");
      expect(passwordProblems("P@ssw0rd1234")).toEqual(["common"]);
      expect(passwordProblems("Qwerty@12345")).toEqual(["common"]);
      expect(passwordProblems("Fieldstack123!")).toEqual(["common"]);
      expect(validatePassword("Welcome@1234").errors).toEqual(["너무 흔한 비밀번호입니다. 다른 비밀번호를 고르세요."]);
    });

    it("짧고 약하면 이유를 한꺼번에", () => {
      expect(passwordProblems("short")).toEqual(["tooShort", "noUpper", "noDigit", "noSpecial"]);
      expect(passwordProblems("")).toEqual(["tooShort", "noUpper", "noLower", "noDigit", "noSpecial"]);
    });

    it("화면용 규칙 상태: 규칙마다 통과·미통과, 빈 값은 모두 미통과", () => {
      expect(PASSWORD_RULES).toEqual(["length", "upper", "lower", "digit", "special", "notCommon"]);
      expect(passwordRuleStates(VALID)).toEqual({ length: true, upper: true, lower: true, digit: true, special: true, notCommon: true });
      expect(Object.values(passwordRuleStates("")).every((v) => v === false)).toBe(true);
      expect(passwordRuleStates("Password123!")).toMatchObject({ length: true, notCommon: false });
      expect(passwordRuleStates("abc")).toEqual({ length: false, upper: false, lower: true, digit: false, special: false, notCommon: true });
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
