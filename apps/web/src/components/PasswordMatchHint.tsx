import { useTranslation } from "react-i18next";

import { Icon } from "@fieldstack/controls";

import { passwordMatchState } from "../lib/passwordMatch";

import "../styles/password-rules.css";

// 비밀번호 확인 칸 아래: 입력하는 동안 "✓ 일치" / "✗ 다름" (설치 마법사·회원가입·비밀번호 변경·복구).
// 확인 칸이 비어 있으면 아무것도 보이지 않는다. 화면 읽기 프로그램에는 바뀔 때마다 알려 준다.

interface PasswordMatchHintProps {
  password: string;
  confirm: string;
  id?: string;
}

export function PasswordMatchHint({ password, confirm, id }: PasswordMatchHintProps) {
  const { t } = useTranslation();
  const state = passwordMatchState(password, confirm);
  return (
    <p id={id} className={`pw-match pw-match-${state}`} aria-live="polite">
      {state !== "empty" && (
        <>
          <Icon name={state === "match" ? "check" : "x"} size="sm" />
          <span>{state === "match" ? t("passwordMatch.match") : t("passwordMatch.mismatch")}</span>
        </>
      )}
    </p>
  );
}
