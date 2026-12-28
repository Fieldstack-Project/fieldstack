-- ── 004_info.sql ─────────────────────────────────────────────────
-- 밖에서 찾아 연결한 작품 정보 (TMDB·MyAnimeList·Wikidata 중 하나). 작품마다 하나.
-- 사용자가 적은 값(media_works)과 섞지 않고 따로 둔다 — 연결을 끊으면 이 줄과 받은 포스터만 지운다.
--
-- external_kind·external_id: 공급자의 번호 (tmdb: 'tv'·'123', mal: 'tv'·'456', wikidata: 'movie'·'Q789')
-- title_local: Wikidata 에서 보탠 한국어 제목 (한국어 제목이 없는 MyAnimeList 에 연결했을 때)
-- poster_ref:  받아서 Core 저장소에 넣은 포스터. 사용자가 올린 포스터(media_works.poster_ref)가 있으면 그쪽을 보여 준다.
-- fetched_at:  받은 때. 공급자 약관의 보관 기한(TMDB 6개월) 전에 다시 받고, 못 받으면 내용과 포스터를 지운다
--              (title 이 NULL, 어느 작품에 연결했는지는 남김).

CREATE TABLE IF NOT EXISTS media_work_info (
  id                 {{UUID_PRIMARY_KEY}},
  user_id            UUID         NOT NULL,
  work_id            UUID         NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  provider           TEXT         NOT NULL CHECK (provider IN ('tmdb', 'mal', 'wikidata')),
  external_kind      TEXT         NOT NULL CHECK (external_kind IN ('tv', 'movie')),
  external_id        TEXT         NOT NULL,
  lang               TEXT         NOT NULL,                -- 받을 때의 언어 ('ko', 'en')
  title              TEXT,
  title_local        TEXT,
  original_title     TEXT,
  overview           TEXT,
  release_date       TEXT,                                 -- 'YYYY-MM-DD'·'YYYY-MM'·'YYYY'
  seasons            INTEGER,
  episodes           INTEGER,
  genres             TEXT         NOT NULL DEFAULT '[]',   -- JSON 배열
  poster_ref         TEXT,
  fetched_at         TIMESTAMPTZ  NOT NULL,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_work_info_work ON media_work_info (work_id);
CREATE INDEX IF NOT EXISTS idx_media_work_info_user ON media_work_info (user_id);
