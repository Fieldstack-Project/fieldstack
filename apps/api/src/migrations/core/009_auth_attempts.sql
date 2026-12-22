-- ── 009_auth_attempts.sql ───────────────────────────────────────
-- 로그인·TOTP·관리자 PIN 확인 시도 횟수 기록 (시도 제한).
-- 서버를 다시 켜도 잠금이 풀리지 않도록 DB에 남긴다.
--
--   scope   : 'admin_pin' | 'login' | 'totp'
--   subject : 'ip:<주소>' 또는 'target:<대상>' (이메일 등은 해시로만 저장)
--   failures       : 마지막 잠금(또는 처음) 뒤 연속 실패 수
--   lock_level     : 지금까지 걸린 잠금 횟수 (잠금 시간이 이 값에 따라 늘어남)
--   locked_until   : 잠금이 풀리는 시각 (Unix ms, 0이면 잠금 없음)
--   last_failure_at: 마지막 실패 시각 (Unix ms)
-- PIN·비밀번호 값은 저장하지 않는다.

CREATE TABLE IF NOT EXISTS auth_attempts (
  scope            TEXT    NOT NULL,
  subject          TEXT    NOT NULL,
  failures         INTEGER NOT NULL DEFAULT 0,
  lock_level       INTEGER NOT NULL DEFAULT 0,
  locked_until     BIGINT  NOT NULL DEFAULT 0,
  last_failure_at  BIGINT  NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, subject)
);
