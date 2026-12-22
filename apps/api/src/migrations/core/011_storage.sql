-- ── 011_storage.sql ─────────────────────────────────────────────
-- 파일 저장소 (로컬 · NAS · S3 호환) — 단계 11.
--
-- storage_backends: 관리자가 추가한 저장소. 'local'(데이터 루트의 uploads 폴더)은 앱이 처음 시작할 때 넣고 지울 수 없다.
--   kind              : 'local' | 'nas' | 's3'
--   config            : 비밀값이 아닌 설정 JSON (NAS: { path }, S3: { endpoint, region, bucket, pathStyle, prefix })
--   secret_ciphertext : S3 접근 키 (AES-256-GCM 암호문 — 외부 API 키와 같은 secret.key / FIELDSTACK_SECRET_KEY)
--   secret_hint       : 접근 키 ID 끝 4자리 앞에 •••• (화면에는 이것만 보임)
--   last_status       : 'ok' | 'error' (마지막 작업·시험 결과), last_error : 이유 (비밀값 가림)
-- storage_rules: 어느 저장소에 새 파일을 쓸지. scope '*' = 기본 저장소, '<모듈>' = 모듈 전체, '<모듈>:<파일 종류>'.
--   가장 좁은 규칙이 이긴다. 규칙이 없으면 'local'.
-- storage_files: 파일마다 저장소 식별자와 파일 키. 모듈은 ref만 자기 표에 넣는다.
--   ref        : 모듈이 가진 값 ('file:<uuid>', 또는 옮긴 예전 영수증이면 예전 키 'uploads/…' 그대로)
--   backend_id : 이 파일이 있는 저장소 — 기본 저장소를 바꿔도 그대로라서 옛 파일은 원래 저장소에서 열린다
--   object_key : 저장소 안 위치 (예: ledger/receipts/<uuid>.jpg)
--   표에 없는 'uploads/<키>' ref(6단계까지 만든 영수증)는 'local' 저장소의 <키>로 본다.
-- storage_moves: 파일 옮기기 작업 기록 (미리보기 → 복사 → 검증 → 전환, 원본은 남김).

CREATE TABLE IF NOT EXISTS storage_backends (
  id                 TEXT    PRIMARY KEY,
  kind               TEXT    NOT NULL,
  name               TEXT    NOT NULL,
  config             TEXT    NOT NULL DEFAULT '{}',
  secret_ciphertext  TEXT,
  secret_hint        TEXT,
  created_at         TEXT    NOT NULL,
  updated_at         TEXT    NOT NULL,
  last_status        TEXT,
  last_error         TEXT,
  last_checked_at    TEXT,
  last_ok_at         TEXT
);

CREATE TABLE IF NOT EXISTS storage_rules (
  scope       TEXT PRIMARY KEY,
  backend_id  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS storage_files (
  ref            TEXT    PRIMARY KEY,
  backend_id     TEXT    NOT NULL,
  object_key     TEXT    NOT NULL,
  module         TEXT    NOT NULL,
  kind           TEXT    NOT NULL,
  size_bytes     BIGINT,
  sha256         TEXT,
  content_type   TEXT,
  original_name  TEXT,
  created_at     TEXT    NOT NULL,
  updated_at     TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_storage_files_backend ON storage_files (backend_id, module, kind);

CREATE TABLE IF NOT EXISTS storage_moves (
  id              TEXT    PRIMARY KEY,
  from_backend    TEXT    NOT NULL,
  to_backend      TEXT    NOT NULL,
  scope_module    TEXT,
  scope_kind      TEXT,
  status          TEXT    NOT NULL,
  phase           TEXT,
  total           INTEGER NOT NULL DEFAULT 0,
  done_count      INTEGER NOT NULL DEFAULT 0,
  total_bytes     BIGINT  NOT NULL DEFAULT 0,
  error           TEXT,
  result          TEXT,
  source_cleanup  TEXT,
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL,
  finished_at     TEXT
);
