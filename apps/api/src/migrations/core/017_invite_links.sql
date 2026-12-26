-- ── 017_invite_links.sql ────────────────────────────────────────
-- 화이트리스트 없애기 + 초대 링크 가입 (5부 F5, 결정 #28 바뀜 줄 — 오너 2026-12-26).
--
--   whitelist_rules    : 지운다. 가입은 켜기·끄기와 초대 링크로만 정하고, 로그인은 계정이 있으면 된다.
--   auth.registration  : 'off' | 'whitelist' | 'open' → 'true' | 'false' ('open'이었던 곳만 켬)
--   users.display_name : 가입할 때 본인이 적은 이름 (없으면 NULL — 화면은 이메일을 보여 줌)
--   invite_links       : 관리자가 만든 초대 링크
--     token_hash : 링크 토큰의 SHA-256. 원문은 만들 때 한 번만 보여 주고 어디에도 남기지 않는다
--     email      : 관리자가 미리 정한 이메일 (소문자). 있으면 그 이메일로만 가입
--     max_uses   : 쓸 수 있는 횟수, used_count : 이 링크로 만든 계정 수
--     revoked_at : 취소한 시각 (NULL = 취소하지 않음)
-- 예전 백업(화이트리스트 표가 있음)을 복원하면 001부터 다시 만들고 행을 넣은 뒤 이 파일이 이어서 돈다.

DROP TABLE IF EXISTS whitelist_rules;

UPDATE system_settings SET value = CASE WHEN value = 'open' THEN 'true' ELSE 'false' END
  WHERE key = 'auth.registration';

ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT;

CREATE TABLE IF NOT EXISTS invite_links (
  id         {{UUID_PRIMARY_KEY}},
  token_hash TEXT        NOT NULL UNIQUE,
  note       TEXT,
  email      TEXT,
  max_uses   INTEGER     NOT NULL DEFAULT 1,
  used_count INTEGER     NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_by UUID        REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT {{NOW}}
);
