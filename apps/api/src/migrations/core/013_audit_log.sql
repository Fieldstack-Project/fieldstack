-- ── 013_audit_log.sql ───────────────────────────────────────────
-- 감사 로그 (5부 F4, 단계 18): 로그인·계정·관리자 동작을 한 줄씩 남긴다. 관리자 화면 "감사 로그" 탭이 읽는다.
--
--   id          : 줄 id (보통 무작위 UUID. 백업 기록에서 옮겨 온 줄은 'backup-history:<기록 id>' — 같은 일을 두 번 넣지 않게)
--   created_at  : 시각 (ISO 8601 UTC, 예: 2026-12-26T01:02:03.456Z — 글자 순서 = 시간 순서)
--   actor_id    : 한 사람의 사용자 id (모르면 NULL — 로그인 전·예약 작업 등). 사용자를 지워도 기록은 남도록 FK를 걸지 않는다
--   actor_email : 그때의 이메일 (로그인 실패는 입력한 이메일)
--   action      : 동작 이름 (예: 'auth.login', 'admin.user.delete') — 목록은 apps/api/src/audit/actions.ts
--   target      : 대상 (예: 'user:<id> a@b.c', 'module:ledger') — 없으면 NULL
--   result      : 'success' | 'failure'
--   ip, user_agent : 요청한 곳 (브라우저 정보는 앞 200자만)
--   detail      : 짧은 세부 (500자까지)
-- 비밀번호·토큰·PIN·키 값은 절대 넣지 않는다. 오래된 줄은 앱이 정리한다(기본 365일, audit/service.ts).

CREATE TABLE IF NOT EXISTS audit_log (
  id          TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  actor_id    TEXT,
  actor_email TEXT,
  action      TEXT NOT NULL,
  target      TEXT,
  result      TEXT NOT NULL,
  ip          TEXT,
  user_agent  TEXT,
  detail      TEXT
);

CREATE INDEX IF NOT EXISTS audit_log_created ON audit_log (created_at);
CREATE INDEX IF NOT EXISTS audit_log_action_created ON audit_log (action, created_at);
CREATE INDEX IF NOT EXISTS audit_log_actor_created ON audit_log (actor_id, created_at);
