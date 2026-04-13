-- ============================================================
-- CASP Database Schema
-- File: 04_onchain_monitor.sql
-- Module: M8 - Onchain Monitor
-- ============================================================

-- ── Onchain Transactions ─────────────────────────────────────
-- Raw blockchain transactions detected by the monitor
CREATE TABLE onchain_transactions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chain               chain_id NOT NULL,
  tx_hash             TEXT NOT NULL,
  block_number        BIGINT,
  block_hash          TEXT,
  tx_index            INT,                        -- position in block
  from_address        TEXT NOT NULL,
  to_address          TEXT NOT NULL,
  memo                TEXT,                       -- for chains with tag/memo
  amount_raw          NUMERIC(78,0) NOT NULL,     -- raw integer (wei, satoshi, etc.)
  asset_id            UUID REFERENCES assets(id),
  contract_address    TEXT,                       -- null for native assets
  direction           TEXT NOT NULL
                      CHECK (direction IN ('INBOUND','OUTBOUND')),
  -- Confirmation tracking
  confirmations       INT NOT NULL DEFAULT 0,
  required_confirmations INT NOT NULL,
  is_final            BOOLEAN NOT NULL DEFAULT FALSE,
  finalized_at        TIMESTAMPTZ,
  -- Classification
  tx_type             TEXT NOT NULL DEFAULT 'UNKNOWN'
                      CHECK (tx_type IN ('DEPOSIT','WITHDRAWAL_CONFIRM','UNKNOWN','SWEEP')),
  -- Links to business objects
  transfer_id         UUID,                       -- linked to transfers.id after processing
  -- Raw data
  raw_data            JSONB,                      -- full tx receipt / block data
  -- Timestamps
  detected_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  first_seen_block    BIGINT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (chain, tx_hash)
);

CREATE INDEX idx_onchain_tx_hash         ON onchain_transactions(tx_hash, chain);
CREATE INDEX idx_onchain_tx_to_address   ON onchain_transactions(to_address, chain);
CREATE INDEX idx_onchain_tx_from_address ON onchain_transactions(from_address, chain);
CREATE INDEX idx_onchain_tx_asset        ON onchain_transactions(asset_id);
CREATE INDEX idx_onchain_tx_is_final     ON onchain_transactions(is_final) WHERE is_final = FALSE;
CREATE INDEX idx_onchain_tx_transfer     ON onchain_transactions(transfer_id) WHERE transfer_id IS NOT NULL;
SELECT create_updated_at_trigger('onchain_transactions');

-- ── Confirmation Updates Log ──────────────────────────────────
CREATE TABLE onchain_confirmation_events (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  onchain_tx_id     UUID NOT NULL REFERENCES onchain_transactions(id),
  confirmations     INT NOT NULL,
  block_number      BIGINT NOT NULL,
  is_final          BOOLEAN NOT NULL DEFAULT FALSE,
  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_confirm_events_tx ON onchain_confirmation_events(onchain_tx_id);

-- ── Address Subscriptions ─────────────────────────────────────
-- Addresses the monitor is watching
CREATE TABLE address_subscriptions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chain             chain_id NOT NULL,
  address           TEXT NOT NULL,
  purpose           TEXT NOT NULL CHECK (purpose IN ('DEPOSIT','WITHDRAWAL_CONFIRM','SWEEP')),
  linked_address_id UUID REFERENCES deposit_addresses(id),
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deactivated_at    TIMESTAMPTZ,
  UNIQUE (chain, address, purpose)
);

CREATE INDEX idx_addr_subscriptions_active ON address_subscriptions(chain, address) WHERE is_active = TRUE;
