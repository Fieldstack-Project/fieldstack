-- ── 021_theme_name.sql ──────────────────────────────────────────
-- users.theme_name: 이 사람이 고른 테마 이름 ('fieldstack' | 'high-contrast'). NULL = 정하지 않음 → fieldstack.
--   예전부터 있던 users.theme 은 밝기 모드(light·dark·system)이고 뜻이 그대로다.

ALTER TABLE users ADD COLUMN IF NOT EXISTS theme_name TEXT;
