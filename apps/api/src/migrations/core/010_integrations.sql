-- ── 010_integrations.sql ────────────────────────────────────────
-- 외부 API 연동 관리 (관리 상태 화면).
--
-- integrations: 연동마다 관리자가 정한 값과 마지막 상태
--   paused          : 관리자가 멈춤 (멈추면 그 연동만 요청하지 않음)
--   key_ciphertext  : API 키 (AES-256-GCM 암호문 — 키는 <데이터 루트>/secret.key 또는 FIELDSTACK_SECRET_KEY)
--   key_hint        : 키 끝 4자리 앞에 •••• (화면에는 이것만 보임)
--   limit_count     : 기간마다 Fieldstack이 보낼 최대 요청 수 (NULL이면 한도 없음)
--   limit_period    : 'day' | 'month' (UTC 기준)
--   last_status     : 'ok' | 'error' | 'limited' | 'paused' | 'no_key'
--   last_error      : 마지막 오류 (비밀값 가림)
-- integration_usage: 날짜(UTC)별 Fieldstack이 센 요청 수 — 제공자 청구 수치와 다를 수 있음
--   requests: 보낸 요청, failures: 그중 실패, blocked: 한도·멈춤 때문에 보내지 않은 요청

CREATE TABLE IF NOT EXISTS integrations (
  id               TEXT    PRIMARY KEY,
  paused           BOOLEAN NOT NULL DEFAULT {{BOOLEAN_FALSE}},
  key_ciphertext   TEXT,
  key_hint         TEXT,
  key_updated_at   TEXT,
  limit_count      INTEGER,
  limit_period     TEXT    NOT NULL DEFAULT 'month',
  last_status      TEXT,
  last_error       TEXT,
  last_checked_at  TEXT,
  last_success_at  TEXT,
  updated_at       TEXT
);

CREATE TABLE IF NOT EXISTS integration_usage (
  integration_id  TEXT    NOT NULL,
  day             TEXT    NOT NULL,
  requests        INTEGER NOT NULL DEFAULT 0,
  failures        INTEGER NOT NULL DEFAULT 0,
  blocked         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (integration_id, day)
);
