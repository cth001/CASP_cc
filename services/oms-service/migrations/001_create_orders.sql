-- ============================================================
-- M14: Order Management Service — Schema
-- Migration: 001_create_orders.sql
-- ============================================================

-- ── Order status enum (11-state machine) ──────────────────────
-- State transitions:
--   AUTHORIZED → FREEZING → FROZEN → SUBMITTING → SUBMITTED
--   → PARTIALLY_FILLED → FILLED → SETTLING → SETTLED  (happy path)
--   Any non-terminal → FAILED                          (error path)
--   AUTHORIZED | FROZEN → CANCELLED                    (user cancels)

CREATE TYPE order_status AS ENUM (
  'AUTHORIZED',       -- Auth confirmed; order record created
  'FREEZING',         -- Ledger freeze in flight (idempotency guard)
  'FROZEN',           -- Funds frozen; submitted to LP
  'SUBMITTING',       -- Being dispatched to LP adapter
  'SUBMITTED',        -- At LP, awaiting execution
  'PARTIALLY_FILLED', -- Partial fill received from LP
  'FILLED',           -- Fully filled; settle in progress
  'SETTLING',         -- Ledger settle in flight
  'SETTLED',          -- Trade complete ✅ (terminal)
  'FAILED',           -- Unrecoverable failure (terminal)
  'CANCELLED'         -- User / system cancelled (terminal)
);

CREATE TYPE order_side AS ENUM ('BUY', 'SELL');

-- ── Core orders table ─────────────────────────────────────────
CREATE TABLE orders (
  id                      UUID         PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Origin chain: Quote → Authorization → Order
  quote_id                UUID         NOT NULL,
  authorization_id        UUID         NOT NULL,

  -- Parties
  user_id                 UUID         NOT NULL,
  institution_id          UUID,

  -- Trade specification (copied from quote snapshot — immutable for audit)
  base_asset_symbol       VARCHAR(20)  NOT NULL,
  quote_asset_symbol      VARCHAR(20)  NOT NULL,
  side                    order_side   NOT NULL,
  base_amount             NUMERIC(36,18) NOT NULL,
  quote_amount            NUMERIC(36,18) NOT NULL,
  fee_amount              NUMERIC(36,18) NOT NULL DEFAULT 0,
  net_amount              NUMERIC(36,18) NOT NULL DEFAULT 0,

  -- Execution tracking (updated as fills arrive)
  filled_base_amount      NUMERIC(36,18) NOT NULL DEFAULT 0,
  filled_quote_amount     NUMERIC(36,18) NOT NULL DEFAULT 0,

  -- State
  status                  order_status NOT NULL DEFAULT 'AUTHORIZED',

  -- Ledger idempotency keys (prevent double-freeze / double-settle)
  freeze_idempotency_key  VARCHAR(100) UNIQUE,
  settle_idempotency_key  VARCHAR(100) UNIQUE,

  -- LP integration
  lp_order_id             VARCHAR(100),
  lp_name                 VARCHAR(50),

  -- Failure info
  failure_reason          TEXT,
  failed_at               TIMESTAMPTZ,

  -- State timestamps
  authorized_at           TIMESTAMPTZ,
  frozen_at               TIMESTAMPTZ,
  submitted_at            TIMESTAMPTZ,
  filled_at               TIMESTAMPTZ,
  settled_at              TIMESTAMPTZ,
  cancelled_at            TIMESTAMPTZ,

  created_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Order events (append-only audit log) ──────────────────────
-- Every state transition is recorded here for compliance/audit.
-- NEVER UPDATE or DELETE rows in this table.
CREATE TABLE order_events (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     UUID        NOT NULL REFERENCES orders(id),
  from_status  order_status,
  to_status    order_status NOT NULL,
  event_type   VARCHAR(100) NOT NULL,   -- e.g. 'AUTHORIZATION_CONFIRMED', 'EXECUTION_FILLED'
  payload      JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- PostgreSQL Rule to prevent UPDATE/DELETE on order_events (immutability)
CREATE RULE order_events_no_update AS ON UPDATE TO order_events DO INSTEAD NOTHING;
CREATE RULE order_events_no_delete AS ON DELETE TO order_events DO INSTEAD NOTHING;

-- ── Indexes ───────────────────────────────────────────────────
CREATE UNIQUE INDEX orders_quote_id_uidx    ON orders (quote_id);      -- 1 order per quote
CREATE UNIQUE INDEX orders_auth_id_uidx     ON orders (authorization_id);
CREATE INDEX orders_user_id_idx             ON orders (user_id, created_at DESC);
CREATE INDEX orders_status_idx              ON orders (status) WHERE status NOT IN ('SETTLED', 'FAILED', 'CANCELLED');
CREATE INDEX orders_lp_order_id_idx         ON orders (lp_order_id) WHERE lp_order_id IS NOT NULL;
CREATE INDEX order_events_order_id_idx      ON order_events (order_id, created_at);

-- ── Auto-update updated_at ─────────────────────────────────────
CREATE OR REPLACE FUNCTION update_orders_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_updated_at
  BEFORE UPDATE ON orders
  FOR EACH ROW
  EXECUTE FUNCTION update_orders_updated_at();

-- ── Comments ──────────────────────────────────────────────────
COMMENT ON TABLE orders IS
  'M14: One order per quote. Unique indexes on quote_id and authorization_id '
  'ensure a single order is created per authorized trade, preventing double-execution. '
  'Trade details are copied from the quote snapshot at order creation time — '
  'they are immutable for compliance even if the quote record is later modified.';

COMMENT ON TABLE order_events IS
  'Append-only audit log of every order state transition. '
  'PostgreSQL Rules prevent UPDATE and DELETE. Used for compliance reporting.';

COMMENT ON COLUMN orders.freeze_idempotency_key IS
  'Idempotency key passed to Ledger /ops/freeze. Format: order:{id}:freeze. '
  'Unique constraint prevents duplicate freeze calls even under retry.';

COMMENT ON COLUMN orders.settle_idempotency_key IS
  'Idempotency key passed to Ledger /ops/settle. Format: order:{id}:settle.';
