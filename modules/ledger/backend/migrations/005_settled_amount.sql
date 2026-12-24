-- Migration 005 (단계 14 추가): 해외 결제의 실제 청구 금액
--
-- 해외 결제는 카드사가 실제로 청구한 금액(카드사 환율·해외 결제 수수료 포함)이 기준 환율(ECB) 환산과 다르다.
-- settled_amount   : 실제 청구된 금액 (선택). 비어 있으면 지금처럼 거래일 기준 환율로 환산한다.
-- settled_currency : 그 금액의 통화 (보통 표시 통화). 원통화와 같으면 저장하지 않는다(서비스가 비움).
-- 기존 거래는 둘 다 비워 둔다 (NULL).

ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS settled_amount DECIMAL(15,2);
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS settled_currency TEXT;
