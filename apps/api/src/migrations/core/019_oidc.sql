-- ── 019_oidc.sql ────────────────────────────────────────────────
-- 싱글 사인온 (OIDC, 5부 F5 ③, 결정 #28). 공급자 설정은 system_settings의 auth.oidc_* 에 둔다 (시크릿은 암호문).
--
--   oidc_identities : 공급자의 계정과 이 앱 계정의 연결. 사용자를 지우면 함께 지워진다.
--     issuer, subject : 공급자가 정한 사람 번호. 로그인은 이 두 값으로만 찾는다 (이메일은 바뀌거나 남에게 넘어갈 수 있음)
--     email           : 마지막 로그인 때 공급자가 알려 준 이메일 — 화면에 보여 주기만 한다
--     한 사용자는 공급자마다 하나만 연결한다
--   users.password_set : 본인이 아는 비밀번호가 있는지. 패스키·싱글 사인온으로만 가입했거나 관리자가 만들고
--     아직 비밀번호를 정하지 않은 계정은 FALSE — 마지막 로그인 방법을 해제하지 못하게 하는 데 쓴다.
--     (이 파일 전에 패스키로 가입한 계정은 구분할 수 없어 TRUE로 남는다)

CREATE TABLE IF NOT EXISTS oidc_identities (
  id           {{UUID_PRIMARY_KEY}},
  user_id      UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issuer       TEXT        NOT NULL,
  subject      TEXT        NOT NULL,
  email        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT {{NOW}},
  last_used_at TIMESTAMPTZ,
  UNIQUE (issuer, subject),
  UNIQUE (user_id, issuer)
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS password_set BOOLEAN NOT NULL DEFAULT {{BOOLEAN_TRUE}};

UPDATE users SET password_set = {{BOOLEAN_FALSE}} WHERE is_temp_password = {{BOOLEAN_TRUE}};
