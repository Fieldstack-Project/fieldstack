-- ── 002_import.sql (단계 16) ────────────────────────────────────
-- 다른 곳(노션)에서 가져온 이력. 작품·항목·후기의 source_ref 와 함께 같은 것을 두 번 넣지 않게 한다.
-- content_hash: 가져올 때의 원문 지문 — 같으면 "이미 가져옴", 다르면 "충돌"(노션 쪽이 바뀜).
-- child_refs:   그때까지 본 항목·후기의 source_ref (JSON) — 앱에서 지운 것을 다시 만들지 않게 한다.
-- work_id 는 외래 키가 아니다: 작품을 지워도 "가져왔다가 지움"을 알아야 하므로 이력은 남긴다.

CREATE TABLE IF NOT EXISTS media_imports (
  id             {{UUID_PRIMARY_KEY}},
  user_id        UUID         NOT NULL,
  source         TEXT         NOT NULL,              -- 'notion'
  file_name      TEXT,
  file_hash      TEXT,                               -- 올린 파일의 SHA-256
  created_count  INTEGER      NOT NULL DEFAULT 0,
  updated_count  INTEGER      NOT NULL DEFAULT 0,
  kept_count     INTEGER      NOT NULL DEFAULT 0,
  skipped_count  INTEGER      NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE INDEX IF NOT EXISTS idx_media_imports_user ON media_imports (user_id);

CREATE TABLE IF NOT EXISTS media_import_items (
  id            {{UUID_PRIMARY_KEY}},
  user_id       UUID         NOT NULL,
  import_id     UUID         NOT NULL REFERENCES media_imports(id) ON DELETE CASCADE,
  source_ref    TEXT         NOT NULL,
  content_hash  TEXT         NOT NULL,
  title         TEXT         NOT NULL,
  result        TEXT         NOT NULL CHECK (result IN ('created', 'updated', 'kept')),
  work_id       UUID,
  child_refs    TEXT         NOT NULL DEFAULT '[]',
  raw           TEXT,                                -- 가져올 때의 원문 (나중에 확인용)
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
CREATE INDEX IF NOT EXISTS idx_media_import_items_ref ON media_import_items (user_id, source_ref);
CREATE INDEX IF NOT EXISTS idx_media_import_items_import ON media_import_items (import_id);
