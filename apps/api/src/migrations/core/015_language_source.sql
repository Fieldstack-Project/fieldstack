-- ── 015_language_source.sql ─────────────────────────────────────
-- users.language_source: 화면 언어를 누가 정했는지 (5부 F5 후속).
--   NULL   = 아직 아무도 정하지 않음 (language 열은 기본값 'en')
--   'auto' = 첫 로그인 때 브라우저 언어(navigator.language·Accept-Language)로 정함
--   'user' = 본인이 개인 설정에서 고름
-- 첫 로그인 때 NULL이면 한 번만 브라우저 언어로 맞춘다. 본인이 고른 값('user')은 절대 바꾸지 않는다.
-- 이미 있는 계정 중 로그인해 설정을 저장한 적이 있거나 기본값이 아닌 언어를 쓰는 사람은 본인이 고른 것으로 본다.

ALTER TABLE users ADD COLUMN IF NOT EXISTS language_source TEXT;
UPDATE users SET language_source = 'user'
  WHERE language_source IS NULL AND (prefs_updated_at IS NOT NULL OR language <> 'en');
