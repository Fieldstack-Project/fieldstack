import { describe, expect, it } from "vitest";

import {
  WIZARD_STEPS,
  dotState,
  nextStep,
  previousStep,
  RETRY_EDIT_STEP,
  stepPosition,
} from "../src/lib/setupWizardSteps";

// 설치 마법사 단계 나눔 (F5 후속): DB 설정과 관리자 계정이 다른 단계

describe("설치 마법사 단계", () => {
  it("시작 → 데이터베이스 → 관리자 계정 → 설치 → 완료", () => {
    expect(WIZARD_STEPS).toEqual(["welcome", "database", "admin", "progress", "complete"]);
    expect(nextStep("welcome")).toBe("database");
    expect(nextStep("database")).toBe("admin");
    expect(nextStep("admin")).toBe("progress");
    expect(nextStep("complete")).toBe("complete");
  });

  it("이전은 입력 단계 사이에서만", () => {
    expect(previousStep("welcome")).toBeNull();
    expect(previousStep("database")).toBe("welcome");
    expect(previousStep("admin")).toBe("database");
    expect(previousStep("progress")).toBeNull();
    expect(previousStep("complete")).toBeNull();
    // 설치 오류에서 돌아가면 관리자 계정 단계 (DB 단계는 그 앞)
    expect(RETRY_EDIT_STEP).toBe("admin");
  });

  it("단계 표시: 위치와 점 상태", () => {
    expect(stepPosition("welcome")).toEqual({ current: 1, total: 5 });
    expect(stepPosition("admin")).toEqual({ current: 3, total: 5 });
    expect(WIZARD_STEPS.map((s) => dotState(s, "admin"))).toEqual(["done", "done", "active", "todo", "todo"]);
  });
});
