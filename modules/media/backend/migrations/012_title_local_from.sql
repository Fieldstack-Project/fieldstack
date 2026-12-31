-- ── 012_title_local_from.sql ─────────────────────────────────────
-- 보탠 한국어 제목(title_local)을 어디서 받았는지 — 'tmdb' 또는 'wikidata'.
-- 출처 표시가 다르고, TMDB 것은 보관 기한(6개월)이 있어 따로 지울 수 있어야 한다.
-- 지금까지 보탠 것은 모두 Wikidata 것이다.

ALTER TABLE media_work_info ADD COLUMN IF NOT EXISTS title_local_from TEXT;
UPDATE media_work_info SET title_local_from = 'wikidata' WHERE title_local IS NOT NULL AND title_local_from IS NULL;
