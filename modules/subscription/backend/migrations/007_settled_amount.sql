-- ── 007_settled_amount.sql (단계 14 추가) ───────────────────────────
-- 해외 결제의 실제 청구 금액 (카드사 환율·수수료 포함, 보통 표시 통화). 선택 — 비어 있으면 기준 환율로 환산.
-- 결제됨 확인 때 적고, 가계부로 넘길 때 같이 넘긴다. 기존 줄은 비워 둔다.

ALTER TABLE subscription_payments ADD COLUMN IF NOT EXISTS settled_amount DECIMAL(15,2);
ALTER TABLE subscription_payments ADD COLUMN IF NOT EXISTS settled_currency TEXT;
