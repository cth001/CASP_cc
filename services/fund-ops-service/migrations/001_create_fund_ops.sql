-- M9: Fund Operations — Deposit & Withdrawal state machines

-- ── Deposits ──────────────────────────────────────────────────────────────────
CREATE TYPE deposit_status AS ENUM (
  'DETECTED',              -- M8 saw blockchain tx, not yet confirmed
  'PENDING_CONFIRMATION',  -- tracking block confirmations
  'CONFIRMED',             -- blockchain threshold met
  'CREDITING',             -- calling M10 Ledger pending_deposit → available
  'CREDITED',              -- Ledger credited — terminal ✅
  'FAILED',                -- crediting or validation failed — terminal ❌
  'DUPLICATE'              -- same tx_hash seen twice — terminal ❌
);

CREATE TABLE deposits (
  id                        UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                   UUID          NOT NULL,
  institution_id            UUID,
  chain                     VARCHAR(20)   NOT NULL,
  asset_symbol              VARCHAR(20)   NOT NULL,
  amount                    NUMERIC(36,18) NOT NULL,
  from_address              VARCHAR(200),
  to_address                VARCHAR(200)  NOT NULL,
  tx_hash                   VARCHAR(100)  NOT NULL,
  block_number              BIGINT,
  deposit_address_id        UUID,
  blockchain_tx_id          UUID,             -- detected_transactions.id from M8
  confirmation_count        INT           NOT NULL DEFAULT 0,
  required_confirmations    INT           NOT NULL DEFAULT 12,
  status                    deposit_status NOT NULL DEFAULT 'DETECTED',
  failure_reason            TEXT,
  ledger_idempotency_key    VARCHAR(100)  UNIQUE,   -- prevents double-credit on retry
  detected_at               TIMESTAMPTZ,
  confirmed_at              TIMESTAMPTZ,
  credited_at               TIMESTAMPTZ,
  failed_at                 TIMESTAMPTZ,
  created_at                TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Dedup: one deposit record per blockchain tx
CREATE UNIQUE INDEX ux_deposits_tx_hash ON deposits (chain, tx_hash);
CREATE INDEX ix_deposits_user ON deposits (user_id);
CREATE INDEX ix_deposits_status ON deposits (status) WHERE status NOT IN ('CREDITED','FAILED','DUPLICATE');

-- ── Withdrawals ───────────────────────────────────────────────────────────────
CREATE TYPE withdrawal_status AS ENUM (
  'REQUESTED',         -- user initiated
  'RISK_PENDING',      -- submitted to M11 Risk Engine
  'RISK_REJECTED',     -- M11 rejected — terminal ❌
  'PENDING_APPROVAL',  -- awaiting human approver (large amounts)
  'APPROVED',          -- ready to broadcast
  'BROADCASTING',      -- calling Fireblocks to submit tx
  'BROADCAST',         -- tx on mempool/chain, awaiting confirmation
  'CONFIRMING',        -- M8 tracking block confirmations
  'CONFIRMED',         -- blockchain threshold met
  'SETTLING',          -- debiting M10 Ledger
  'SETTLED',           -- Ledger debited — terminal ✅
  'FAILED',            -- any step failed — terminal ❌
  'CANCELLED'          -- user cancelled before broadcast — terminal ❌
);

CREATE TABLE withdrawals (
  id                     UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                UUID          NOT NULL,
  institution_id         UUID,
  chain                  VARCHAR(20)   NOT NULL,
  asset_symbol           VARCHAR(20)   NOT NULL,
  amount                 NUMERIC(36,18) NOT NULL,
  to_address             VARCHAR(200)  NOT NULL,
  address_tag            VARCHAR(100),                    -- memo/tag for XRP/XLM
  fee_amount             NUMERIC(36,18),
  net_amount             NUMERIC(36,18),                  -- amount - fee
  tx_hash                VARCHAR(100),
  fireblocks_tx_id       VARCHAR(100),
  status                 withdrawal_status NOT NULL DEFAULT 'REQUESTED',
  failure_reason         TEXT,
  freeze_idempotency_key VARCHAR(100)  UNIQUE,   -- M10 Ledger freeze (pre-broadcast)
  debit_idempotency_key  VARCHAR(100)  UNIQUE,   -- M10 Ledger settle (post-confirm)
  risk_decision_id       UUID,
  approved_by            UUID,
  requested_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  risk_submitted_at      TIMESTAMPTZ,
  approved_at            TIMESTAMPTZ,
  broadcast_at           TIMESTAMPTZ,
  confirmed_at           TIMESTAMPTZ,
  settled_at             TIMESTAMPTZ,
  failed_at              TIMESTAMPTZ,
  cancelled_at           TIMESTAMPTZ,
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX ix_withdrawals_user ON withdrawals (user_id);
CREATE INDEX ix_withdrawals_status ON withdrawals (status)
  WHERE status NOT IN ('SETTLED','FAILED','CANCELLED','RISK_REJECTED');
CREATE INDEX ix_withdrawals_tx_hash ON withdrawals (tx_hash) WHERE tx_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;
CREATE TRIGGER deposits_updated_at BEFORE UPDATE ON deposits FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER withdrawals_updated_at BEFORE UPDATE ON withdrawals FOR EACH ROW EXECUTE FUNCTION set_updated_at();
