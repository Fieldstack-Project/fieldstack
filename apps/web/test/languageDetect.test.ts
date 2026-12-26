import { describe, expect, it } from "vitest";

import { initialLanguage, pickSupportedLanguage } from "../src/i18n/detect";

// 새 사용자 언어 자동 감지 (F5 후속): 고른 값 → 브라우저 언어 → 기본값(en)

describe("화면 언어 고르기", () => {
  it("지역이 붙은 브라우저 언어도 지원 언어로 맞춘다", () => {
    expect(pickSupportedLanguage(["ko-KR", "en-US"])).toBe("ko");
    expect(pickSupportedLanguage(["fr-FR", "en_GB"])).toBe("en");
    expect(pickSupportedLanguage(["KO"])).toBe("ko");
  });

  it("지원 언어가 없으면 기본값", () => {
    expect(pickSupportedLanguage(["ja-JP", "zh-CN"])).toBe("en");
    expect(pickSupportedLanguage([])).toBe("en");
    expect(pickSupportedLanguage([null, undefined, ""], "ko")).toBe("ko");
  });

  it("이 기기에 고른 언어가 있으면 브라우저 언어보다 먼저", () => {
    expect(initialLanguage("en", ["ko-KR"])).toBe("en");
    expect(initialLanguage("ko", ["en-US"])).toBe("ko");
    // 고른 값이 없거나 모르는 값이면 브라우저 언어
    expect(initialLanguage(null, ["ko-KR"])).toBe("ko");
    expect(initialLanguage("xx", ["ko-KR"])).toBe("ko");
    expect(initialLanguage(undefined, ["de"])).toBe("en");
  });

  it("서버 기본 언어(DEFAULT_LANGUAGE)는 고른 값도 맞는 브라우저 언어도 없을 때만", () => {
    expect(initialLanguage(null, ["fr-FR"], "ko")).toBe("ko");
    expect(initialLanguage(null, ["en-US"], "ko")).toBe("en");
    expect(initialLanguage("en", ["fr-FR"], "ko")).toBe("en");
  });
});
