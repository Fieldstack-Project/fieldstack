-- ── 013_drop_title_local_from.sql ────────────────────────────────
-- 보탠 한국어 제목은 이제 Wikidata 에서만 받으므로(오너 2027-01-01) 출처 칸이 필요 없다.
-- TMDB 에서 받아 둔 것은 지운다 — 다시 받을 때 Wikidata 것으로 채워진다.

UPDATE media_work_info SET title_local = NULL WHERE title_local_from = 'tmdb';
ALTER TABLE media_work_info DROP COLUMN title_local_from;
