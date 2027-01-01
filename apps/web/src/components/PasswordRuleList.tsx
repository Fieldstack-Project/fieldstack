import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { Icon } from "@fieldstack/controls";
import {
  PASSWORD_POLICY,
  PASSWORD_RULES,
  passwordRuleStates,
  type PasswordProblem,
  type PasswordRule,
} from "@fieldstack/core/browser";

import "../styles/password-rules.css";

// 새 비밀번호 아래에 규칙마다 ✓/✗를 보여 준다 (비밀번호 변경·복구·초대 가입·설치 마법사).
// 규칙은 core의 passwordRuleStates 한 곳에서 오고, 서버도 같은 규칙(validatePassword)으로 검사한다.

interface PasswordRuleListProps {
  value: string;
  /** 입력을 시작했거나 제출했으면 true — 그 전에는 ✓/✗ 대신 흐린 점만 */
  active: boolean;
  id?: string;
}

export function PasswordRuleList({ value, active, id }: PasswordRuleListProps) {
  const { t } = useTranslation();
  const states = passwordRuleStates(value);
  return (
    <ul className="pw-rules" id={id} aria-label={t("passwordPolicy.label")}>
      {PASSWORD_RULES.map((rule) => (
        <RuleItem key={rule} rule={rule} met={states[rule]} active={active} label={ruleLabel(t, rule)} />
      ))}
    </ul>
  );
}

function RuleItem({ met, active, label }: { rule: PasswordRule; met: boolean; active: boolean; label: string }) {
  const { t } = useTranslation();
  const state = !active ? "idle" : met ? "ok" : "fail";
  return (
    <li className={`pw-rule pw-rule-${state}`} aria-live="polite">
      <Icon name={state === "ok" ? "check" : state === "fail" ? "x" : "circle"} size="sm" />
      <span>{label}</span>
      {/* ✓/✗ 기호는 읽지 않게 숨겼으므로 화면 읽기 프로그램에는 말로 */}
      {active && <span className="pw-rule-sr">{` — ${met ? t("passwordPolicy.met") : t("passwordPolicy.notMet")}`}</span>}
    </li>
  );
}

function ruleLabel(t: TFunction, rule: PasswordRule): string {
  return t(`passwordPolicy.rules.${rule}`, { min: PASSWORD_POLICY.minLength, max: PASSWORD_POLICY.maxLength });
}

/** 거절 이유 코드(core passwordProblems·서버 WEAK_PASSWORD의 problems)를 번역해 한 줄로 */
export function passwordProblemText(t: TFunction, problems: readonly PasswordProblem[] | readonly string[]): string {
  return problems
    .map((p) => t(`passwordPolicy.problems.${p}`, { min: PASSWORD_POLICY.minLength, max: PASSWORD_POLICY.maxLength }))
    .join(" ");
}
