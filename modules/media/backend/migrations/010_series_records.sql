-- ── 010_series_records.sql ───────────────────────────────────────
-- 시리즈 구성과 내 시청 기록을 잇는 짝, 그리고 시리즈 구성에 직접 더한 작품.
-- 둘 다 번호만 둔다 — 받은 내용(제목·포스터)은 media_series_items 에 있고 보관 기한도 거기서 지킨다.
--
-- media_series_pairs: 항목마다 짝 하나 (한 카드에 항목이 여럿일 수는 있음 — 분할 방영)
-- item_keys: 짝인 작품의 번호들 (JSON 배열, 'tmdb:season:1001:2'·'mal:5001'). 다시 받아 카드가 새로 만들어져도 이 번호로 찾는다.
--            빈 배열이면 사용자가 짝을 푼 것 — 저절로 다시 잇지 않는다
-- by_user:   사용자가 고른 짝 (아니면 확실해서 저절로 이은 것)
-- episodes:  짝인 작품의 전체 회차. 받은 값이라 시리즈 구성이 바뀌거나 보관 기한이 지나면 함께 바뀌거나 지워진다
--
-- media_series_added: 저절로 찾지 못해 사용자가 더한 작품 (다시 받을 때 함께 받음)

CREATE TABLE IF NOT EXISTS media_series_pairs (
  entry_id   UUID     PRIMARY KEY REFERENCES media_entries(id) ON DELETE CASCADE,
  work_id    UUID     NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  user_id    UUID     NOT NULL,
  item_keys  TEXT     NOT NULL,
  by_user    BOOLEAN  NOT NULL,
  episodes   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_media_series_pairs_work ON media_series_pairs (work_id);
CREATE INDEX IF NOT EXISTS idx_media_series_pairs_user ON media_series_pairs (user_id);

CREATE TABLE IF NOT EXISTS media_series_added (
  work_id        UUID         NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  user_id        UUID         NOT NULL,
  provider       TEXT         NOT NULL CHECK (provider IN ('tmdb', 'mal')),
  external_kind  TEXT         NOT NULL CHECK (external_kind IN ('tv', 'movie')),
  external_id    TEXT         NOT NULL,
  added_at       TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (work_id, provider, external_kind, external_id)
);
