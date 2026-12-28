-- ── 008_series.sql ───────────────────────────────────────────────
-- 연결한 작품의 "시리즈 구성"(시즌·속편·전편·극장판·외전) — 보여 주기만 하고 사용자의 기록과는 따로 둔다.
-- 공급자마다 받은 그대로 두고, 같은 작품을 하나로 묶는 것은 읽을 때 한다 (backend/info/series-merge.ts).
--
-- media_series: 작품·공급자마다 언제 무엇으로 받았는지. 보관 기한(TMDB 6개월, MAL 30일마다 갱신)을 여기서 지킨다
-- root:        그 공급자에서 시작한 번호 (tmdb: 'tv:1001', mal: '5001,5003', wikidata: 'Q1'), 그 공급자에 없으면 NULL
-- external_id: tmdb 'season:1001:2'·'movie:2001', mal '5001', wikidata 'Q1'
-- same_as:     Wikidata 가 알려 준 다른 공급자의 번호 (JSON 배열, 'mal:5001'·'tmdb:movie:2001')

CREATE TABLE IF NOT EXISTS media_series (
  work_id      UUID         NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  user_id      UUID         NOT NULL,
  provider     TEXT         NOT NULL CHECK (provider IN ('tmdb', 'mal', 'wikidata')),
  root         TEXT,
  fetched_at   TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (work_id, provider)
);

CREATE TABLE IF NOT EXISTS media_series_items (
  id              {{UUID_PRIMARY_KEY}},
  work_id         UUID         NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  user_id         UUID         NOT NULL,
  provider        TEXT         NOT NULL CHECK (provider IN ('tmdb', 'mal', 'wikidata')),
  external_id     TEXT         NOT NULL,
  item_type       TEXT         NOT NULL,
  relation        TEXT,
  title           TEXT         NOT NULL,
  title_local     TEXT,
  original_title  TEXT,
  release_date    TEXT,
  episodes        INTEGER,
  poster          TEXT,
  poster_ref      TEXT,
  same_as         TEXT         NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_series_items ON media_series_items (work_id, provider, external_id);
