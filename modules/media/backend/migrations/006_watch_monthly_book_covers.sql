-- ── 006_watch_monthly_book_covers.sql ───────────────────────────
-- 1) 볼 수 있는 곳은 작품 정보보다 자주(한 달) 새로 받으므로 받은 때를 따로 적는다.
--    보관 기한은 작품 정보와 함께 지킨다 — watch_fetched_at 은 늘 fetched_at 과 같거나 나중이다.
-- 2) 도서 표지 — 사용자가 올린 것만. cover_ref 는 포스터와 같은 저장소 종류(media:poster)의 ref.

ALTER TABLE media_work_info ADD COLUMN IF NOT EXISTS watch_fetched_at TIMESTAMPTZ;
UPDATE media_work_info SET watch_fetched_at = fetched_at WHERE watch_kr IS NOT NULL;

ALTER TABLE media_books ADD COLUMN IF NOT EXISTS cover_ref TEXT;
