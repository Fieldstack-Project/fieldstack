-- ── 020_module_order.sql ────────────────────────────────────────
-- users.module_order: 이 사람이 정한 모듈 순서 (사이드바·홈의 모듈 카드).
--   모듈 이름의 JSON 배열 (예: '["media","ledger"]'). NULL = 정하지 않음 → 기본 순서.
--   여기에 없는 모듈(새로 설치하거나 켠 것)은 맨 아래에 붙이고, 지금 없는 모듈 이름은 무시한다.

ALTER TABLE users ADD COLUMN IF NOT EXISTS module_order TEXT;
