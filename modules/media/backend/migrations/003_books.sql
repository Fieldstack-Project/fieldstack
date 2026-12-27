-- ── 003_books.sql (F1b) ─────────────────────────────────────────
-- 애니의 원작 도서와 보유 권수. 작품(media_works)에 붙거나, 애니가 없는 도서면 work_id 가 비어 있다.
-- 작품을 지워도 도서는 남는다 (가지고 있는 책의 기록이므로 — work_id 만 비움).
--
-- book_type:     NULL = 종류 미상. is_original: 원작이면 참, 스핀오프·앤솔로지·팬북 같은 관련 도서면 거짓.
-- ownership:     owned 보유 · planned 구매 예정 · none 없음
-- owned_volumes: 가지고 있는 권수 (종이·전자 어느 쪽이든, 같은 권을 둘 다 가져도 하나). NULL = 보유하지만 권수 미상.
-- owned_paper·owned_ebook: 종이책·전자책으로 나눠 알 때만.
-- link_ref:      가져오기에서 짐작한 애니의 source_ref — 애니를 나중에 가져오면 그때 붙인다.

CREATE TABLE IF NOT EXISTS media_books (
  id              {{UUID_PRIMARY_KEY}},
  user_id         UUID         NOT NULL,
  work_id         UUID         REFERENCES media_works(id) ON DELETE SET NULL,
  title           TEXT         NOT NULL,
  search_key      TEXT         NOT NULL DEFAULT '',
  book_type       TEXT CHECK (book_type IS NULL OR book_type IN ('manga', 'light_novel', 'novel', 'webtoon', 'other')),
  is_original     BOOLEAN      NOT NULL DEFAULT {{BOOLEAN_TRUE}},
  total_volumes   INTEGER CHECK (total_volumes IS NULL OR total_volumes >= 0),
  ownership       TEXT         NOT NULL DEFAULT 'none' CHECK (ownership IN ('owned', 'planned', 'none')),
  owned_volumes   INTEGER CHECK (owned_volumes IS NULL OR owned_volumes >= 0),
  owned_paper     INTEGER CHECK (owned_paper IS NULL OR owned_paper >= 0),
  owned_ebook     INTEGER CHECK (owned_ebook IS NULL OR owned_ebook >= 0),
  memo            TEXT,
  source_ref      TEXT,
  link_ref        TEXT,
  user_edited_at  TIMESTAMPTZ,                       -- 사용자가 화면에서 만들거나 고친 때 (가져오기가 덮어쓰지 않게)
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}},
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE INDEX IF NOT EXISTS idx_media_books_user ON media_books (user_id);
CREATE INDEX IF NOT EXISTS idx_media_books_work ON media_books (work_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_books_source ON media_books (user_id, source_ref);

-- 가져온 이력의 도서 (작품이면 work_id, 도서면 book_id)
ALTER TABLE media_import_items ADD COLUMN IF NOT EXISTS book_id UUID;
