// ── 가입 확인 메일 (SMTP) 자리 ────────────────────────────────────
//
// 결정 #28: 스스로 가입할 때 SMTP가 켜져 있으면 확인 메일로 이메일을 인증하고, 꺼져 있으면 인증 없이 가입한다.
// 메일 보내기(결정 #7 SMTP 설정)는 아직 없다. 그래서 지금은 늘 꺼짐이고, 가입은 메일 확인 없이 된다.
// SMTP를 만들 때 이 인터페이스를 채우고(enabled + 확인 메일 보내기·확인 토큰), routes/auth.ts의 가입 갈래를 잇는다.

export interface SignupMail {
  /** 확인 메일을 보낼 수 있는지 (SMTP가 켜져 있고 설정이 맞는지) */
  enabled(): boolean;
}

/** 메일 보내기 없음 (지금) */
export const NO_SIGNUP_MAIL: SignupMail = { enabled: () => false };
