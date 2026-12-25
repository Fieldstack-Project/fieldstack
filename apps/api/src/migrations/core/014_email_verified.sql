-- ── 014_email_verified.sql ──────────────────────────────────────
-- users.email_verified: 이메일을 확인했는지 (5부 F5, 결정 #28).
--   - 메일 확인 없이 스스로 가입한 계정은 FALSE로 만든다 — 나중에 싱글 사인온(OIDC)이 같은 이메일의
--     이 계정에 저절로 붙지 않게 하려는 표시.
--   - 이미 있는 계정(설치 마법사·관리자가 만든 계정)은 관리자가 넣은 이메일이므로 TRUE로 둔다.
-- 보안 탭 설정(비밀번호 로그인·회원가입 허용·2단계 인증 요구)은 이미 있는 system_settings 표에 넣는다 (새 표 없음).

ALTER TABLE users ADD COLUMN email_verified BOOLEAN NOT NULL DEFAULT {{BOOLEAN_TRUE}};
