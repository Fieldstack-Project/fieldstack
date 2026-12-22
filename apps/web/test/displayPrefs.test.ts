import { afterEach, describe, expect, it } from "vitest";

import {
  formatDate,
  formatDateTime,
  formatMoney,
  setDisplayPrefs,
  todayString,
} from "../src/lib/displayPrefs";

// ── 날짜·금액 표시가 개인 설정을 따르는지 (단계 13) ─────────────────

afterEach(() => {
  setDisplayPrefs({ language: "ko", timezone: null, currency: null });
});

describe("표시 설정", () => {
  it("시각은 설정한 시간대로, 날짜만 있는 값(거래일)은 그날 그대로", () => {
    const at = "2026-12-23T23:30:00.000Z";
    setDisplayPrefs({ language: "ko", timezone: "Asia/Seoul" });
    expect(formatDateTime(at)).toContain("2026. 12. 24.");
    expect(formatDateTime(at)).toContain("08:30");
    setDisplayPrefs({ timezone: "America/Los_Angeles" });
    expect(formatDateTime(at)).toContain("2026. 12. 23.");
    expect(formatDateTime(at)).toContain("15:30");
    // 거래일 "2026-12-25" 는 어느 시간대에서도 25일
    for (const tz of ["Asia/Seoul", "America/Los_Angeles", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      setDisplayPrefs({ timezone: tz });
      expect(formatDate("2026-12-25")).toBe("2026. 12. 25.");
    }
  });

  it("오늘(새 거래 기본 날짜)은 설정한 시간대 기준", () => {
    const now = new Date("2026-12-23T16:00:00.000Z"); // 서울 12/24 01:00, LA 12/23 08:00
    setDisplayPrefs({ timezone: "Asia/Seoul" });
    expect(todayString(now)).toBe("2026-12-24");
    setDisplayPrefs({ timezone: "America/Los_Angeles" });
    expect(todayString(now)).toBe("2026-12-23");
  });

  it("금액: 통화 없는 값은 표시 통화로(숫자는 그대로), 통화 있는 값은 그 통화로, 형식은 언어를 따름", () => {
    setDisplayPrefs({ language: "ko", currency: null });
    expect(formatMoney(12345)).toBe("₩12,345");
    setDisplayPrefs({ currency: "USD" });
    expect(formatMoney(12345)).toBe("US$12,345.00");
    setDisplayPrefs({ language: "en" });
    expect(formatMoney(12345)).toBe("$12,345.00");
    expect(formatMoney(9.99, "EUR")).toBe("€9.99");
    expect(formatMoney(1500.4, "JPY")).toBe("¥1,500");
    expect(formatDate("2026-12-25")).toBe("12/25/2026");
  });
});
