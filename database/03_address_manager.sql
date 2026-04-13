-- ============================================================
-- CASP Database Schema
-- File: 03_address_manager.sql
-- Module: M7 - Address Manager
-- ============================================================

-- ── Assets Reference Table ───────────────────────────────────
CREATE TABLE assets (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol       TEXT NOT NULL UNIQUE,      -- BTC, ETH, USDT, etc.
  name         TEXT NOT NULL,
  asset_type   asset_type NOT NULL,
  chain        chain_id NOT NULL,
  decimals     INT NOT NULL DEFAULT 18,
  contract_address TEXT,                  -- null for native assets (BTC, ETH)
  is_active    BOOLEAN NOT NULL DEFAULT TRUE,
  min_deposit  NUMERIC(36,18),
  min_withdraw NUMERIC(36,18),
  withdraw_fee NUMERIC(36,18),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_assets_symbol ON assets(symbol);
CREATE INDEX idx_assets_chain  ON assets(chain);
SELECT create_updated_at_trigger('assets');

-- ── Deposit Addresses ────────────────────────────────────────
CREATE TABLE deposit_addresses (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id),
  asset_id        UUID NOT NULL REFERENCES assets(id),
  chain           chain_id NOT NULL,
  address         TEXT NOT NULL,
  memo            TEXT,                   -- for chains requiring memo/tag (XRP, EOS, Stellar)
  address_type    TEXT NOT NULL DEFAULT 'STANDARD'
                  CHECK (address_type IN ('STANDARD','SEGWIT','BECH32','EVM')),
  -- Lifecycle
  status          TEXT NOT NULL DEFAULT 'ACTIVE'
                  CHECK (status IN ('ACTIVE','DEPRECATED','ARCHIVED')),
  deprecated_at   TIMESTAMPTZ,
  deprecated_reason TEXT,
  -- Custody reference
  custody_wallet_id TEXT,                -- Fireblocks vault account / wallet ID
  custody_address_id TEXT,              -- Fireblocks asset wallet ID
  -- Assignment tracking
  first_used_at   TIMESTAMPTZ,
  last_used_at    TIMESTAMPTZ,
  total_deposits  INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (address, chain, memo)          -- address+memo must be globally unique per chain
);

CREATE INDEX idx_deposit_addresses_user         ON deposit_addresses(user_id, asset_id);
CREATE INDEX idx_deposit_addresses_address      ON deposit_addresses(address, chain);
CREATE INDEX idx_deposit_addresses_status       ON deposit_addresses(status);
CREATE INDEX idx_deposit_addresses_custody      ON deposit_addresses(custody_wallet_id);
SELECT create_updated_at_trigger('deposit_addresses');

-- ── Address Pool (pre-generated, unassigned) ──────────────────
-- Addresses are pre-generated in bulk via Fireblocks and stored here
-- before assignment to users
CREATE TABLE address_pool (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chain               chain_id NOT NULL,
  address             TEXT NOT NULL UNIQUE,
  memo                TEXT,
  address_type        TEXT NOT NULL,
  custody_wallet_id   TEXT NOT NULL,
  custody_address_id  TEXT NOT NULL,
  assigned_at         TIMESTAMPTZ,                -- null = available
  assigned_to_user_id UUID REFERENCES users(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_address_pool_chain_unassigned
  ON address_pool(chain)
  WHERE assigned_at IS NULL;
