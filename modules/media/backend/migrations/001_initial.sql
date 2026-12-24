-- ── 001_initial.sql (단계 15) ───────────────────────────────────
-- 미디어 기록 모듈: 애니메이션 시리즈·영화
--
-- 작품(media_works) ─┬─ 항목(media_entries: 시즌·파트·OVA·OAD·극장판…) ── 시청 회차(media_watch_runs)
--                     │                                                 └─ 기록 되돌리기용 기록(media_progress_log)
--                     ├─ 후기(media_reviews, 작품 전체 또는 항목 하나)
--                     ├─ 소장(media_owned: 에피소드 구매·종이책·전자책·굿즈·디스크)
--                     ├─ 링크(media_links: OTT·원작·위키…, 버전)
--                     └─ 추천 분류(media_work_categories ↔ media_categories, 사용자가 이름을 바꿈)
--
-- 날짜는 'YYYY-MM-DD' 글자(TEXT)로 둔다 — 비어 있으면(NULL) "미상". 화수·수량도 NULL = 미상.
-- source_ref: 다른 곳에서 가져온 기록의 출처 식별자 (단계 16 노션 가져오기 — 같은 것을 두 번 넣지 않게).
--             NULL 은 UNIQUE 에서 서로 다르게 취급되므로 직접 만든 기록은 몇 개든 됨 (PostgreSQL·SQLite 같음).
-- 표는 이 마이그레이션에서만 만든다 (백업 복원이 마이그레이션을 다시 돌려 표를 만들고 행을 넣음).

-- ── 작품 ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS media_works (
  id           {{UUID_PRIMARY_KEY}},
  user_id      UUID         NOT NULL,
  kind         TEXT         NOT NULL CHECK (kind IN ('series', 'movie')),
  title_ko     TEXT,
  title_ja     TEXT,
  title_en     TEXT,
  aliases      TEXT         NOT NULL DEFAULT '[]',   -- JSON 배열 (별칭·줄임말)
  tags         TEXT         NOT NULL DEFAULT '[]',   -- JSON 배열 (사용자 태그)
  search_key   TEXT         NOT NULL DEFAULT '',     -- 모든 제목·별칭을 정규화해 '|'로 이은 것 (검색용)
  poster_ref   TEXT,                                 -- Core 저장소 ref ('file:<uuid>')
  memo         TEXT,
  source_ref   TEXT,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}},
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE INDEX IF NOT EXISTS idx_media_works_user ON media_works (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_works_source ON media_works (user_id, source_ref);

-- ── 항목 (시즌·파트·OVA·OAD·극장판·스페셜) — 시청 상태는 항목마다 ──
CREATE TABLE IF NOT EXISTS media_entries (
  id              {{UUID_PRIMARY_KEY}},
  user_id         UUID         NOT NULL,
  work_id         UUID         NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  entry_type      TEXT         NOT NULL CHECK (entry_type IN ('season', 'part', 'ova', 'oad', 'movie', 'special', 'other')),
  seq_number      INTEGER,                           -- 몇 기·몇 번째 파트 (없으면 NULL)
  label           TEXT,                              -- 화면 이름 (예: '2기', '1쿨', '무한열차편')
  title           TEXT,                              -- 항목 자체 제목 (극장판 부제 등)
  total_episodes  INTEGER CHECK (total_episodes IS NULL OR total_episodes >= 0),
  status          TEXT         NOT NULL DEFAULT 'planned'
                  CHECK (status IN ('planned', 'watching', 'completed', 'on_hold', 'waiting_sequel')),
  sort_order      INTEGER      NOT NULL DEFAULT 0,
  memo            TEXT,
  source_ref      TEXT,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}},
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE INDEX IF NOT EXISTS idx_media_entries_work ON media_entries (work_id);
CREATE INDEX IF NOT EXISTS idx_media_entries_user ON media_entries (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_entries_source ON media_entries (user_id, source_ref);

-- ── 시청 회차 (첫 시청 = 1, 재시청마다 하나씩 — 지나간 회차는 지우지 않으면 그대로 남음) ──
CREATE TABLE IF NOT EXISTS media_watch_runs (
  id            {{UUID_PRIMARY_KEY}},
  user_id       UUID         NOT NULL,
  entry_id      UUID         NOT NULL REFERENCES media_entries(id) ON DELETE CASCADE,
  run_number    INTEGER      NOT NULL CHECK (run_number >= 1),
  status        TEXT         NOT NULL CHECK (status IN ('watching', 'completed', 'on_hold', 'stopped')),
  started_on    TEXT,
  finished_on   TEXT,
  last_episode  INTEGER CHECK (last_episode IS NULL OR last_episode >= 0),
  memo          TEXT,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}},
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_watch_runs_number ON media_watch_runs (entry_id, run_number);
CREATE INDEX IF NOT EXISTS idx_media_watch_runs_user ON media_watch_runs (user_id);

-- ── 빠른 기록(다음 화·상태 바꾸기·재시청 시작)의 전·후 — 되돌리기용 ──
CREATE TABLE IF NOT EXISTS media_progress_log (
  id              {{UUID_PRIMARY_KEY}},
  user_id         UUID         NOT NULL,
  entry_id        UUID         NOT NULL REFERENCES media_entries(id) ON DELETE CASCADE,
  seq             INTEGER      NOT NULL,             -- 항목마다 1, 2, 3 … (되돌리기는 큰 것부터)
  action          TEXT         NOT NULL,
  before_state    TEXT         NOT NULL,             -- JSON
  after_state     TEXT         NOT NULL,             -- JSON
  created_run_id  UUID,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}},
  undone_at       TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_progress_log_seq ON media_progress_log (entry_id, seq);

-- ── 추천 분류 (TOP Pick · Middle Pick · HOT …, 사용자가 이름·순서를 바꿈) ──
CREATE TABLE IF NOT EXISTS media_categories (
  id          {{UUID_PRIMARY_KEY}},
  user_id     UUID         NOT NULL,
  name        TEXT         NOT NULL,
  color       TEXT,
  sort_order  INTEGER      NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_categories_name ON media_categories (user_id, name);

CREATE TABLE IF NOT EXISTS media_work_categories (
  work_id      UUID  NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  category_id  UUID  NOT NULL REFERENCES media_categories(id) ON DELETE CASCADE,
  PRIMARY KEY (work_id, category_id)
);

-- 사용자별 상태 (기본 분류를 한 번만 넣었는지 — 다 지워도 다시 생기지 않게)
CREATE TABLE IF NOT EXISTS media_user_state (
  user_id              UUID         PRIMARY KEY,
  categories_seeded_at TIMESTAMPTZ
);

-- ── 후기 (자유 서술 + 메모, 작품 전체 또는 항목 하나) ──
CREATE TABLE IF NOT EXISTS media_reviews (
  id              {{UUID_PRIMARY_KEY}},
  user_id         UUID         NOT NULL,
  work_id         UUID         NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  entry_id        UUID         REFERENCES media_entries(id) ON DELETE SET NULL,
  body            TEXT,
  memo            TEXT,
  source_ref      TEXT,
  user_edited_at  TIMESTAMPTZ,                       -- 사용자가 화면에서 쓰거나 고친 때 (가져오기가 덮어쓰지 않게)
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}},
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE INDEX IF NOT EXISTS idx_media_reviews_work ON media_reviews (work_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_media_reviews_source ON media_reviews (user_id, source_ref);

-- ── 소장 (시청과 따로: 에피소드 구매·종이책·전자책·굿즈·디스크 — 보유 여부와 수량) ──
CREATE TABLE IF NOT EXISTS media_owned (
  id          {{UUID_PRIMARY_KEY}},
  user_id     UUID         NOT NULL,
  work_id     UUID         NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  entry_id    UUID         REFERENCES media_entries(id) ON DELETE SET NULL,
  item_type   TEXT         NOT NULL CHECK (item_type IN ('episodes', 'paper_book', 'ebook', 'goods', 'disc', 'other')),
  label       TEXT,
  quantity    INTEGER CHECK (quantity IS NULL OR quantity >= 0),
  owned       BOOLEAN      NOT NULL DEFAULT {{BOOLEAN_TRUE}},
  store       TEXT,
  memo        TEXT,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}},
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE INDEX IF NOT EXISTS idx_media_owned_work ON media_owned (work_id);

-- ── 링크 (OTT별 시청 링크·원작·위키·공식, 일반판·무삭제판 같은 버전) ──
CREATE TABLE IF NOT EXISTS media_links (
  id          {{UUID_PRIMARY_KEY}},
  user_id     UUID         NOT NULL,
  work_id     UUID         NOT NULL REFERENCES media_works(id) ON DELETE CASCADE,
  entry_id    UUID         REFERENCES media_entries(id) ON DELETE SET NULL,
  link_type   TEXT         NOT NULL CHECK (link_type IN ('ott', 'original', 'wiki', 'official', 'other')),
  label       TEXT,
  version     TEXT,
  url         TEXT         NOT NULL,
  sort_order  INTEGER      NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE INDEX IF NOT EXISTS idx_media_links_work ON media_links (work_id);
