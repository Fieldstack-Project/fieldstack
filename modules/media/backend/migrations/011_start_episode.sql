-- ── 011_start_episode.sql ────────────────────────────────────────
-- 시청 회차마다 시작 화수 — 앞부분을 건너뛰고 N화부터 볼 때 (예: 25 → 1~24화는 건너뜀).
-- NULL 이면 1화부터. 이미 있는 기록은 모두 NULL 이라 지금 그대로다.
-- 값의 확인(마지막으로 본 화·전체 화수보다 크지 않은지)은 service.ts 가 한다.

ALTER TABLE media_watch_runs ADD COLUMN IF NOT EXISTS start_episode INTEGER;
