-- ── 016_passkeys.sql ────────────────────────────────────────────
-- 패스키 (WebAuthn, 5부 F5 ②). 한 사용자가 여러 개. 사용자를 지우면 함께 지워진다.
--
--   credential_id : 인증기가 준 번호 (base64url)
--   public_key    : 공개키 (COSE, base64url) — 비밀값이 아니다. 개인키는 기기에만 있다
--   counter       : 서명 횟수. 줄어들면 복제를 의심해 로그인을 거절한다 (늘 0을 주는 인증기도 많음)
--   transports    : 브라우저가 알려 준 연결 방법 (JSON 배열 — internal, hybrid, usb …)
--   rp_id         : 등록한 주소의 호스트 이름. 다른 주소에서는 이 패스키를 쓸 수 없다
--   device_type   : 'singleDevice' (그 기기에만) | 'multiDevice' (계정으로 동기화)
-- 챌린지(한 번만 쓰는 무작위 값, 5분)는 표에 넣지 않고 서버 메모리에만 둔다 — 백업·복원에 섞이지 않게.

CREATE TABLE IF NOT EXISTS passkeys (
  id            {{UUID_PRIMARY_KEY}},
  user_id       UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT        NOT NULL UNIQUE,
  public_key    TEXT        NOT NULL,
  counter       BIGINT      NOT NULL DEFAULT 0,
  transports    TEXT        NOT NULL DEFAULT '[]',
  name          TEXT        NOT NULL,
  rp_id         TEXT        NOT NULL,
  device_type   TEXT        NOT NULL,
  backed_up     BOOLEAN     NOT NULL DEFAULT {{BOOLEAN_FALSE}},
  created_at    TIMESTAMPTZ NOT NULL DEFAULT {{NOW}},
  last_used_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys (user_id);
