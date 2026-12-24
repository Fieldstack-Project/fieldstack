-- Migration 004 (단계 14): 원통화와 연결 키
--
-- currency   : 거래의 원래 통화. 예전 거래에는 통화 칸이 없었고 화면이 표시 통화 기호로 보여 줬으므로,
--              그 사용자의 표시 통화(정하지 않았으면 KRW)로 채운다. 합계는 이 통화에서 표시 통화로 환산한다.
-- source_key : 다른 모듈의 결제와 연결한 표시 (예: 'subscription:<구독 id>:<예정일>').
--              사용자마다 같은 키는 한 거래뿐 → 같은 구독 결제 이벤트를 몇 번 받아도 한 건.
-- import_key : CSV 가져오기 때 그 줄의 지문 (줄 전체 내용 + 같은 내용 줄의 순번).
--              사용자마다 같은 키는 한 거래뿐 → 같은 CSV 를 다시 넣어도 늘지 않는다.
--              금액·날짜가 같아도 다른 줄(시각·잔액·적요가 다름)이면 다른 키라서 별개 거래로 남는다.
-- (NULL 은 UNIQUE 에서 서로 다르게 취급되므로 키 없는 거래는 몇 개든 됨 — PostgreSQL·SQLite 같음)

ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'KRW';

UPDATE ledger_entries
   SET currency = COALESCE(
     (SELECT u.currency FROM users u WHERE u.id = ledger_entries.user_id AND u.currency IS NOT NULL),
     'KRW'
   );

ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS source_key TEXT;
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS import_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_entries_source_key ON ledger_entries (user_id, source_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_entries_import_key ON ledger_entries (user_id, import_key);
