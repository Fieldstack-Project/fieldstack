-- ── 006_payments.sql (단계 14) ─────────────────────────────────────
-- 결제 예정과 실제 결제 분리.
--
-- - 예정(언제 얼마가 나갈지)은 구독 정보(결제일·주기·가격 이력·해지/재개)에서 그때그때 계산하고 저장하지 않는다.
-- - 사용자가 "결제됨"을 누르거나 가계부 CSV 거래가 맞춰졌을 때만 이 표에 한 줄이 생긴다.
--   (구독, 예정일) 하나에 한 줄뿐(UNIQUE) — 확인 버튼을 두 번 눌러도, 이벤트가 다시 와도 한 번만 남는다.
-- - billing_timezone: 청구 시간대. 예정일(날짜)이 이 시간대의 날짜이고, "오늘 결제일이 지났는지"를 이 시간대로 판단한다.
--   비어 있으면 사용자 시간대 → 서버 시간대.

ALTER TABLE subscription_services
  ADD COLUMN IF NOT EXISTS billing_timezone TEXT;

CREATE TABLE IF NOT EXISTS subscription_payments (
  id                {{UUID_PRIMARY_KEY}},
  subscription_id   UUID           NOT NULL REFERENCES subscription_services(id) ON DELETE CASCADE,
  user_id           UUID           NOT NULL,
  -- 예정일 (청구 시간대의 날짜)
  due_date          DATE           NOT NULL,
  -- paid: 결제됨 / skipped: 이번에는 결제 안 됨(무료 기간 등)
  status            TEXT           NOT NULL CHECK (status IN ('paid', 'skipped')),
  expected_amount   DECIMAL(15,2)  NOT NULL,
  expected_currency TEXT           NOT NULL,
  -- 실제 결제 (원통화)
  paid_date         DATE,
  paid_amount       DECIMAL(15,2),
  paid_currency     TEXT,
  -- 가계부 연결: create(새 거래 한 건) / link(기존 거래) / none(가계부에 남기지 않음)
  ledger_mode       TEXT           NOT NULL DEFAULT 'none' CHECK (ledger_mode IN ('create', 'link', 'none')),
  ledger_entry_id   UUID,
  -- manual(결제됨 단추) / csv(가계부 CSV 매칭)
  confirmed_via     TEXT           NOT NULL DEFAULT 'manual' CHECK (confirmed_via IN ('manual', 'csv')),
  created_at        TIMESTAMPTZ    NOT NULL DEFAULT {{NOW}},
  updated_at        TIMESTAMPTZ    NOT NULL DEFAULT {{NOW}},
  UNIQUE (subscription_id, due_date)
);

CREATE INDEX IF NOT EXISTS idx_subscription_payments_user_due
  ON subscription_payments (user_id, due_date);
