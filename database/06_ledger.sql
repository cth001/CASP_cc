-- ============================================================
-- CASP Database Schema
-- File: 06_ledger.sql
-- Module: M10 - Balance & Ledger Service
-- ⚠️  CRITICAL: This is the single source of truth for asset
--     ownership. NEVER bypass this table for balance changes.
-- ============================================================

-- ── Accounts ─────────────────────────────────────────────────
-- Each user/institution can have a main account + sub-accounts
CREATE TABLE accounts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id),
  account_type    TEXT NOT NULL DEFAULT 'MAIN'
                  CHECK (account_type IN ('MAIN','SUB')),
  parent_id       UUID REFERENCES accounts(id),       -- null for MAIN accounts
  name            TEXT,                               -- optional label for sub-accounts
  institution_id  UUID REFERENCES institutions(id),   -- set for institution accounts
  status          TEXT NOT NULL DEFAULT 'ACTIVE'
                  CHECK (status IN ('ACTIVE','FROZEN','CLOSED')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_accounts_user        ON accounts(user_id);
CREATE INDEX idx_accounts_institution ON accounts(institution_id) WHERE institution_id IS NOT NULL;
CREATE INDEX idx_accounts_parent      ON accounts(parent_id) WHERE parent_id IS NOT NULL;
SELECT create_updated_at_trigger('accounts');

-- ── Balances ──────────────────────────────────────────────────
-- Current balance state per account per asset.
-- Updated atomically with ledger_entries in a single transaction.
-- ⚠️  NEVER update this table without creating a corresponding ledger_entry.
CREATE TABLE balances (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            UUID NOT NULL REFERENCES accounts(id),
  asset_id              UUID NOT NULL REFERENCES assets(id),
  -- Balance components (all NON-NEGATIVE)
  available             NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (available >= 0),
  frozen                NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (frozen >= 0),
  pending_deposit       NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (pending_deposit >= 0),
  pending_withdrawal    NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (pending_withdrawal >= 0),
  pending_onchain       NUMERIC(36,18) NOT NULL DEFAULT 0 CHECK (pending_onchain >= 0),
  -- Total = sum of all components (computed)
  total                 NUMERIC(36,18)
                        GENERATED ALWAYS AS (
                          available + frozen + pending_deposit +
                          pending_withdrawal + pending_onchain
                        ) STORED,
  -- Optimistic concurrency control
  version               BIGINT NOT NULL DEFAULT 0,
  last_entry_id         UUID,                          -- ID of last ledger_entry
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, asset_id)
);

CREATE INDEX idx_balances_account ON balances(account_id);
CREATE INDEX idx_balances_asset   ON balances(asset_id);
SELECT create_updated_at_trigger('balances');

-- ── Ledger Entries ────────────────────────────────────────────
-- ⚠️  IMMUTABLE after insertion. No UPDATE or DELETE ever.
-- Double-entry bookkeeping: every business event produces
-- at least 2 entries (debit + credit) that net to zero.
CREATE TABLE ledger_entries (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          UUID NOT NULL REFERENCES accounts(id),
  asset_id            UUID NOT NULL REFERENCES assets(id),
  -- Entry details
  entry_type          TEXT NOT NULL,
  -- Debit types:  FREEZE, DEBIT_AVAILABLE, DEBIT_FROZEN, DEBIT_PENDING_WITHDRAWAL,
  --               DEBIT_PENDING_DEPOSIT, DEBIT_PENDING_ONCHAIN
  -- Credit types: CREDIT_AVAILABLE, CREDIT_FROZEN, RELEASE_FREEZE,
  --               CREDIT_PENDING_DEPOSIT, CREDIT_PENDING_WITHDRAWAL, CREDIT_PENDING_ONCHAIN
  -- Settlement:   SETTLEMENT_DEBIT, SETTLEMENT_CREDIT
  direction           TEXT NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
  amount              NUMERIC(36,18) NOT NULL CHECK (amount > 0),
  -- Balance state this entry affects
  balance_field       TEXT NOT NULL
                      CHECK (balance_field IN (
                        'available','frozen',
                        'pending_deposit','pending_withdrawal','pending_onchain'
                      )),
  -- Balance snapshot AFTER this entry (for point-in-time queries)
  balance_after       NUMERIC(36,18) NOT NULL CHECK (balance_after >= 0),
  -- Business context references
  reference_type      TEXT NOT NULL,
  -- Values: TRADE, DEPOSIT, WITHDRAWAL, SETTLEMENT, ADJUSTMENT, FEE, REVERSAL
  reference_id        UUID NOT NULL,                  -- order_id, transfer_id, etc.
  correlation_id      UUID NOT NULL,                  -- groups related double-entry pairs
  -- Idempotency: prevent duplicate processing
  idempotency_key     TEXT NOT NULL UNIQUE,            -- e.g. "freeze:order_id:account_id"
  -- Sequence for ordering within an account
  sequence_no         BIGSERIAL,                      -- monotonically increasing global
  -- Metadata
  notes               TEXT,
  metadata            JSONB,
  created_by          TEXT NOT NULL,                  -- service name: 'omsService', etc.
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
  -- NOTE: NO updated_at - this table is append-only
);

-- Prevent any UPDATE or DELETE on ledger_entries
CREATE OR REPLACE RULE ledger_no_update AS
  ON UPDATE TO ledger_entries DO INSTEAD NOTHING;
CREATE OR REPLACE RULE ledger_no_delete AS
  ON DELETE TO ledger_entries DO INSTEAD NOTHING;

CREATE INDEX idx_ledger_account_asset   ON ledger_entries(account_id, asset_id, created_at DESC);
CREATE INDEX idx_ledger_reference       ON ledger_entries(reference_type, reference_id);
CREATE INDEX idx_ledger_correlation     ON ledger_entries(correlation_id);
CREATE INDEX idx_ledger_created_at      ON ledger_entries(created_at DESC);
CREATE INDEX idx_ledger_idempotency     ON ledger_entries(idempotency_key);

-- ── Balance Snapshots ─────────────────────────────────────────
-- Daily/periodic snapshots for fast historical balance lookups
-- and reconciliation baseline
CREATE TABLE balance_snapshots (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID NOT NULL REFERENCES accounts(id),
  asset_id        UUID NOT NULL REFERENCES assets(id),
  snapshot_date   DATE NOT NULL,
  snapshot_type   TEXT NOT NULL DEFAULT 'DAILY'
                  CHECK (snapshot_type IN ('DAILY','MONTHLY','MANUAL')),
  available       NUMERIC(36,18) NOT NULL,
  frozen          NUMERIC(36,18) NOT NULL,
  pending_deposit NUMERIC(36,18) NOT NULL,
  pending_withdrawal NUMERIC(36,18) NOT NULL,
  pending_onchain NUMERIC(36,18) NOT NULL,
  total           NUMERIC(36,18) NOT NULL,
  last_entry_id   UUID REFERENCES ledger_entries(id),
  generated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, asset_id, snapshot_date, snapshot_type)
);

CREATE INDEX idx_snapshots_account_date ON balance_snapshots(account_id, snapshot_date DESC);
CREATE INDEX idx_snapshots_date         ON balance_snapshots(snapshot_date);

-- ── Critical Stored Procedure: Freeze Funds ───────────────────
-- Used by OMS when an order is authorized.
-- Atomically moves `amount` from available → frozen.
CREATE OR REPLACE FUNCTION ledger_freeze(
  p_account_id      UUID,
  p_asset_id        UUID,
  p_amount          NUMERIC,
  p_reference_id    UUID,
  p_correlation_id  UUID,
  p_idempotency_key TEXT,
  p_created_by      TEXT
) RETURNS UUID AS $$
DECLARE
  v_balance         balances%ROWTYPE;
  v_entry_id        UUID;
  v_new_available   NUMERIC;
  v_new_frozen      NUMERIC;
BEGIN
  -- Lock the balance row for this account+asset
  SELECT * INTO v_balance
  FROM balances
  WHERE account_id = p_account_id AND asset_id = p_asset_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Balance not found for account % asset %', p_account_id, p_asset_id;
  END IF;

  IF v_balance.available < p_amount THEN
    RAISE EXCEPTION 'Insufficient available balance: have %, need %',
      v_balance.available, p_amount;
  END IF;

  -- Check idempotency
  IF EXISTS (SELECT 1 FROM ledger_entries WHERE idempotency_key = p_idempotency_key) THEN
    SELECT id INTO v_entry_id FROM ledger_entries WHERE idempotency_key = p_idempotency_key;
    RETURN v_entry_id;
  END IF;

  v_new_available := v_balance.available - p_amount;
  v_new_frozen    := v_balance.frozen + p_amount;

  -- Insert ledger entry (DEBIT available)
  INSERT INTO ledger_entries (
    account_id, asset_id, entry_type, direction, amount,
    balance_field, balance_after, reference_type, reference_id,
    correlation_id, idempotency_key, created_by
  ) VALUES (
    p_account_id, p_asset_id, 'FREEZE', 'DEBIT', p_amount,
    'available', v_new_available, 'TRADE', p_reference_id,
    p_correlation_id, p_idempotency_key || ':debit', p_created_by
  ) RETURNING id INTO v_entry_id;

  -- Insert ledger entry (CREDIT frozen)
  INSERT INTO ledger_entries (
    account_id, asset_id, entry_type, direction, amount,
    balance_field, balance_after, reference_type, reference_id,
    correlation_id, idempotency_key, created_by
  ) VALUES (
    p_account_id, p_asset_id, 'FREEZE', 'CREDIT', p_amount,
    'frozen', v_new_frozen, 'TRADE', p_reference_id,
    p_correlation_id, p_idempotency_key || ':credit', p_created_by
  );

  -- Update balances atomically
  UPDATE balances SET
    available  = v_new_available,
    frozen     = v_new_frozen,
    version    = version + 1,
    last_entry_id = v_entry_id,
    updated_at = NOW()
  WHERE account_id = p_account_id AND asset_id = p_asset_id;

  RETURN v_entry_id;
END;
$$ LANGUAGE plpgsql;
