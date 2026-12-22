-- ── 012_notifications_and_prefs.sql ─────────────────────────────
-- 인앱 알림함 + 개인 설정 한 곳으로 — 단계 13.
--
-- notifications: 사용자마다 한 줄. 관리자 알림(백업 실패 등)은 알릴 때 관리자마다 한 줄씩 넣는다
--   (읽음·지우기가 사람마다 따로 되게). audience 로 개인 알림과 구분한다.
--   audience   : 'user' (개인) | 'admin' (관리자)
--   event      : 이벤트 종류 (예: 'backup.failed', 'subscription.payment_due', 'import.result')
--   level      : 'info' | 'ok' | 'warn' | 'error'
--   link       : 앱 안 이동할 곳 (해시, 예: '#admin/backup') — 외부 주소는 넣지 않는다
--   dedupe_key : 같은 일을 두 번 알리지 않게 (같은 사용자 + 같은 키는 한 줄만)
--   read_at    : 읽은 시각 (NULL = 안 읽음)
--   dismissed_at : 지운 시각. 지운 알림은 목록에서 빠지지만 줄은 남겨 같은 일(dedupe_key)이 다시 알려지지 않게 한다
--                  (예: 지운 백업 실패 알림이 서버를 다시 켤 때 되살아나지 않게). 사용자마다 500개를 넘으면 지운 것부터 정말 지운다.
-- notification_prefs: 사용자 × 이벤트 켜기/끄기. 줄이 없으면 이벤트의 기본값.
--
-- users 에 더하는 개인 설정 (NULL = 아직 정하지 않음 → 화면이 기본값을 씀):
--   timezone      : IANA 시간대 이름 (예: 'Asia/Seoul'). NULL = 이 기기(브라우저) 시간대
--   currency      : 표시 통화 (ISO 4217, 예: 'KRW')
--   theme         : 'light' | 'dark' | 'system'
--   startup_route : 로그인 뒤 첫 화면 ('home' | 'marketplace')
--   prefs_updated_at : 개인 설정을 서버에 처음 저장한 시각. NULL 이면 로그인 때 이 기기에 남은 예전 값
--                     (localStorage 의 테마·첫 화면)을 한 번 옮겨 온다.
-- (language 는 005 에서 이미 있음)

CREATE TABLE IF NOT EXISTS notifications (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  audience    TEXT NOT NULL,
  event       TEXT NOT NULL,
  level       TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  link        TEXT,
  source      TEXT NOT NULL,
  dedupe_key  TEXT,
  created_at  TEXT NOT NULL,
  read_at     TEXT,
  dismissed_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS notifications_user_dedupe ON notifications (user_id, dedupe_key);
CREATE INDEX IF NOT EXISTS notifications_user_created ON notifications (user_id, created_at);

CREATE TABLE IF NOT EXISTS notification_prefs (
  user_id     TEXT    NOT NULL,
  event       TEXT    NOT NULL,
  enabled     BOOLEAN NOT NULL,
  updated_at  TEXT    NOT NULL,
  PRIMARY KEY (user_id, event)
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS timezone TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS currency TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS theme TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS startup_route TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS prefs_updated_at TEXT;
