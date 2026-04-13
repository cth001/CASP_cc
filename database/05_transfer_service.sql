-- ============================================================
-- CASP Database Schema
-- File: 05_transfer_service.sql
-- Module: M9 - Transfer Service
-- ============================================================

-- ── Transfers (Unified Deposits & Withdrawals) ───────────────
CREATE TABLE transfers (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_type           TEXT NOT NULL CHECK (transfer_type IN ('DEPOSIT','WITHDRAWAL')),
  user_id                 UUID NOT NULL REFERENCES users(id),
  account_id              UUID,                         -- sub-account for institutions
  asset_id                UUID NOT NULL REFERENCES assets(id),
  chain                   chain_id NOT NULL,
  -- Amount
  amount                  NUMERIC(36,18) NOT NULL CHECK (amount > 0),
  amount_raw              NUMERIC(78,0),               -- raw chain amount (for deposits)
  fee                     NUMERIC(36,18) NOT NULL DEFAULT 0,
  net_amount              NUMERIC(36,18)               -- amount - fee (computed)
                          GENERATED ALWAYS AS (amount - fee) STORED,
  -- Addresses
  from_address            TEXT,
  to_address              TEXT NOT NULL,
  memo                    TEXT,
  -- Status state machine
  -- DEPOSIT states:  DETECTED → PENDING_DEPOSIT → ON_HOLD → CREDITED → REJECTED → MANUAL_REVIEW
  -- WITHDRAWAL states: REQUESTED → PENDING_APPROVAL → PENDING_WITHDRAWAL → ON_HOLD →
  --                    BROADCASTING → PENDING_ONCHAIN → COMPLETED → REJECTED → FAILED
  status                  TEXT NOT NULL,
  -- Onchain reference
  onchain_tx_id           UUID REFERENCES onchain_transactions(id),
  tx_hash                 TEXT,
  -- Ledger references
  ledger_debit_entry_id   UUID,                        -- withdrawal: debit entry ID
  ledger_credit_entry_id  UUID,                        -- deposit: credit entry ID
  -- Exception handling
  exception_type          TEXT                         -- WRONG_CHAIN, UNKNOWN_ADDRESS,
                          CHECK (exception_type IN    -- MISSING_MEMO, DEPRECATED_ADDRESS,
                            ('WRONG_CHAIN','UNKNOWN_ADDRESS',  -- AMOUNT_BELOW_MINIMUM
                             'MISSING_MEMO','DEPRECATED_ADDRESS',
                             'AMOUNT_BELOW_MINIMUM')),
  exception_notes         TEXT,
  -- Withdrawal specific
  withdrawal_request_id   UUID,                        -- links to withdrawal_requests
  approver_id             UUID REFERENCES users(id),
  approved_at             TIMESTAMPTZ,
  rejected_by             UUID REFERENCES users(id),
  rejected_at             TIMESTAMPTZ,
  rejection_reason        TEXT,
  -- Risk reference
  risk_decision_id        UUID,                        -- link to risk decisions
  risk_result             risk_decision,
  on_hold_reason          TEXT,
  -- Custody reference (Fireblocks)
  custody_tx_id           TEXT,                        -- Fireblocks transaction ID
  custody_status          TEXT,                        -- Fireblocks status
  -- Timestamps
  requested_at            TIMESTAMPTZ,
  detected_at             TIMESTAMPTZ,
  credited_at             TIMESTAMPTZ,
  completed_at            TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_transfers_user         ON transfers(user_id);
CREATE INDEX idx_transfers_asset        ON transfers(asset_id);
CREATE INDEX idx_transfers_status       ON transfers(status);
CREATE INDEX idx_transfers_type_status  ON transfers(transfer_type, status);
CREATE INDEX idx_transfers_tx_hash      ON transfers(tx_hash) WHERE tx_hash IS NOT NULL;
CREATE INDEX idx_transfers_onchain      ON transfers(onchain_tx_id) WHERE onchain_tx_id IS NOT NULL;
CREATE INDEX idx_transfers_created_at   ON transfers(created_at);
SELECT create_updated_at_trigger('transfers');

-- ── Transfer State Events (audit trail) ──────────────────────
CREATE TABLE transfer_state_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id     UUID NOT NULL REFERENCES transfers(id),
  from_status     TEXT,
  to_status       TEXT NOT NULL,
  actor_type      TEXT NOT NULL CHECK (actor_type IN ('SYSTEM','OPS','RISK_ENGINE','CUSTOMER')),
  actor_id        UUID REFERENCES users(id),
  reason          TEXT,
  metadata        JSONB,                               -- relevant snapshot data
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_transfer_events_transfer ON transfer_state_events(transfer_id);
CREATE INDEX idx_transfer_events_occurred ON transfer_state_events(occurred_at);

-- ── Withdrawal Requests (before becoming a Transfer) ─────────
CREATE TABLE withdrawal_requests (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id),
  account_id      UUID,
  asset_id        UUID NOT NULL REFERENCES assets(id),
  chain           chain_id NOT NULL,
  amount          NUMERIC(36,18) NOT NULL CHECK (amount > 0),
  to_address      TEXT NOT NULL,
  memo            TEXT,
  -- Approval flow (for institutions)
  requires_approval BOOLEAN NOT NULL DEFAULT FALSE,
  approver_id     UUID REFERENCES users(id),
  -- Status
  status          TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING','APPROVED','REJECTED','PROCESSING','COMPLETED')),
  transfer_id     UUID REFERENCES transfers(id),      -- set when transfer is created
  -- Risk
  risk_decision_id UUID,
  -- Timestamps
  submitted_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ,                        -- withdrawal intent TTL
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_withdrawal_requests_user   ON withdrawal_requests(user_id);
CREATE INDEX idx_withdrawal_requests_status ON withdrawal_requests(status);
SELECT create_updated_at_trigger('withdrawal_requests');
