-- ── 005_watch.sql ────────────────────────────────────────────────
-- 한국에서 볼 수 있는 곳 (TMDB 에 연결한 작품만, 자료 제공 JustWatch).
--
-- watch_kr: JSON { link, flatrate: [{ id, name }], rent: […], buy: […] }. NULL 이면 아직 받지 않음, 빈 목록이면 받았는데 없음.
--           작품 정보와 함께 받고(fetched_at 하나), 보관 기한도 같다.
-- media_watch_logos: 서비스 로고 — 작품마다 겹치므로 서비스마다 한 번만 받아 Core 저장소에 둔다(개인 기록이 아니라 user_id 없음).
--           logo_ref 가 NULL 이면 받지 못한 것 (화면에는 이름만, 다음 갱신 때 다시).

ALTER TABLE media_work_info ADD COLUMN IF NOT EXISTS watch_kr TEXT;

CREATE TABLE IF NOT EXISTS media_watch_logos (
  service_id         INTEGER      PRIMARY KEY,             -- TMDB 의 provider_id
  logo_path          TEXT         NOT NULL,                -- TMDB 의 그림 이름 (바뀌면 다시 받음)
  logo_ref           TEXT,
  fetched_at         TIMESTAMPTZ  NOT NULL
);
