-- ── 009_book_origin.sql ──────────────────────────────────────────
-- 도서의 원제와 글·그림 작가. 직접 적거나, 붙은 애니의 Wikidata "원작"에서 골라 빈 칸을 채운다.
-- origin_id: 골랐던 Wikidata 항목 ('Q123') — 출처를 보여 주는 데만 쓴다 (저절로 다시 받지 않음)

ALTER TABLE media_books ADD COLUMN IF NOT EXISTS original_title TEXT;
ALTER TABLE media_books ADD COLUMN IF NOT EXISTS author TEXT;
ALTER TABLE media_books ADD COLUMN IF NOT EXISTS artist TEXT;
ALTER TABLE media_books ADD COLUMN IF NOT EXISTS origin_id TEXT;
