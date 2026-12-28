-- ── 007_watch_regions.sql ────────────────────────────────────────
-- 볼 수 있는 곳을 한국만이 아니라 고른 나라마다 둔다 (처음에는 한국·일본).
-- media_work_info.watch: 나라 코드 → { link, flatrate, rent, buy } JSON. 앞서 받은 것은 KR 로 옮긴다
-- (고른 나라 중 빠진 것이 있는 작품은 다음 갱신 때 새로 받는다).

ALTER TABLE media_work_info RENAME COLUMN watch_kr TO watch;
UPDATE media_work_info SET watch = '{"KR":' || watch || '}' WHERE watch IS NOT NULL;

-- 사용자마다의 미디어 기록 설정. watch_regions: 볼 수 있는 곳을 받을 나라 ('KR,JP' — 앞에 있는 나라가 카드에 먼저)
CREATE TABLE IF NOT EXISTS media_settings (
  user_id        UUID         PRIMARY KEY,
  watch_regions  TEXT         NOT NULL,
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT {{NOW}}
);
