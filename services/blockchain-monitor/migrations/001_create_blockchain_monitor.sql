-- M8: Blockchain Monitor
-- Tracks detected on-chain transactions and their confirmation progress.

CREATE TYPE tx_direction AS ENUM ('INBOUND', 'OUTBOUND');
CREATE TYPE tx_detection_status AS ENUM (
  'DETECTED',     -- seen in mempool or first block
  'CONFIRMING',   -- has ≥1 confirmation, below threshold
  'CONFIRMED',    -- reached required confirmation threshold → events published
  'ORPHANED'      -- block containing tx was reorganised away
);

CREATE TABLE detected_transactions (
  id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  chain                   VARCHAR(20)   NOT NULL,
  tx_hash                 VARCHAR(100)  NOT NULL,
  block_number            BIGINT,
  block_hash              VARCHAR(100),
  from_address            VARCHAR(200),
  to_address              VARCHAR(200)  NOT NULL,
  asset_symbol            VARCHAR(20)   NOT NULL,
  asset_contract          VARCHAR(200),            -- ERC-20 contract address (null for native)
  amount                  NUMERIC(36,18) NOT NULL,
  raw_amount              VARCHAR(100),             -- raw integer from chain (pre-decimal)
  confirmation_count      INT           NOT NULL DEFAULT 0,
  required_confirmations  INT           NOT NULL,
  direction               tx_direction  NOT NULL DEFAULT 'INBOUND',
  status                  tx_detection_status NOT NULL DEFAULT 'DETECTED',
  -- Resolved via M7 address lookup
  user_id                 UUID,
  institution_id          UUID,
  deposit_address_id      UUID,
  -- Timestamps
  detected_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  confirmed_at            TIMESTAMPTZ,
  orphaned_at             TIMESTAMPTZ,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Primary dedup key: one row per (chain, tx_hash)
CREATE UNIQUE INDEX ux_detected_tx_chain_hash ON detected_transactions (chain, tx_hash);

-- Active transaction tracking (exclude terminal states)
CREATE INDEX ix_detected_tx_active
  ON detected_transactions (chain, status)
  WHERE status IN ('DETECTED','CONFIRMING');

-- Address resolution index
CREATE INDEX ix_detected_tx_to_address ON detected_transactions (to_address, chain);

-- ── Chain configuration ────────────────────────────────────────────────────────
-- Configurable per-chain parameters. Seeded with sensible defaults.
CREATE TABLE chain_configs (
  chain                    VARCHAR(20)  PRIMARY KEY,
  required_confirmations   INT          NOT NULL DEFAULT 12,
  polling_interval_ms      INT          NOT NULL DEFAULT 15000,
  is_active                BOOLEAN      NOT NULL DEFAULT TRUE,
  rpc_url                  VARCHAR(500),
  native_asset_symbol      VARCHAR(20),             -- 'ETH', 'BTC', 'TRX', 'MATIC'
  decimals                 INT          NOT NULL DEFAULT 18,
  created_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

INSERT INTO chain_configs (chain, required_confirmations, polling_interval_ms, native_asset_symbol, decimals) VALUES
  ('ETHEREUM', 12,  15000, 'ETH',   18),
  ('BITCOIN',   6, 600000, 'BTC',    8),
  ('TRON',     20,   3000, 'TRX',    6),
  ('POLYGON', 128,   2000, 'MATIC', 18);

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;
CREATE TRIGGER detected_transactions_updated_at
  BEFORE UPDATE ON detected_transactions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
