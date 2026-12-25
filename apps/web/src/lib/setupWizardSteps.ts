// 설치 마법사 단계 (F5 후속: DB 설정과 관리자 계정을 다른 단계로 나눔).
// 시작(설치 코드) → 데이터베이스 → 관리자 계정 → 설치 → 완료.
// "이전"은 입력 단계 사이에서만 (설치가 시작되면 되돌아가지 않고, 오류일 때만 관리자 계정 단계로 돌아감).

export const WIZARD_STEPS = ["welcome", "database", "admin", "progress", "complete"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

/** 입력하는 단계 (이 단계들 사이에서는 앞뒤로 오갈 수 있고, 입력한 값은 그대로 남는다) */
const INPUT_STEPS: readonly WizardStep[] = ["welcome", "database", "admin"];

export function stepIndex(step: WizardStep): number {
  return WIZARD_STEPS.indexOf(step);
}

/** 단계 표시: 1부터 센 위치와 전체 수 */
export function stepPosition(step: WizardStep): { current: number; total: number } {
  return { current: stepIndex(step) + 1, total: WIZARD_STEPS.length };
}

/** "다음"을 누르면 갈 단계 (마지막 입력 단계 다음은 설치) */
export function nextStep(step: WizardStep): WizardStep {
  const i = stepIndex(step);
  return WIZARD_STEPS[Math.min(i + 1, WIZARD_STEPS.length - 1)] ?? step;
}

/** "이전"으로 갈 단계. 되돌아갈 수 없으면 null */
export function previousStep(step: WizardStep): WizardStep | null {
  if (step === "welcome" || !INPUT_STEPS.includes(step)) return null;
  return WIZARD_STEPS[stepIndex(step) - 1] ?? null;
}

/** 설치 오류에서 "돌아가기"로 갈 단계 — 마지막 입력 단계(관리자 계정) */
export const RETRY_EDIT_STEP: WizardStep = "admin";

/** 단계마다 점 상태 */
export function dotState(dot: WizardStep, current: WizardStep): "done" | "active" | "todo" {
  const a = stepIndex(dot);
  const b = stepIndex(current);
  return a < b ? "done" : a === b ? "active" : "todo";
}
