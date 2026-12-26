-- ── 018_session_remember.sql ────────────────────────────────────
-- sessions.remember: 로그인 화면에서 "로그인 상태 유지"를 켰는지 (5부 F5 후속).
-- 토큰을 새것으로 바꿀 때 어느 기간(SESSION_DURATION / SESSION_DURATION_REMEMBER)을 쓸지 정한다.
-- 이미 있는 로그인은 보통 로그인으로 본다.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS remember BOOLEAN NOT NULL DEFAULT FALSE;
