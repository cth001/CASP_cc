-- M15: LP Adapter — lp_executions table
-- Tracks every order routed to an LP: state, fill accumulation, idempotency.

CREATE TYPE lp_execution_status AS ENUM (
  'PENDING',          -- received from OMS, not yet sent to LP
  'SUBMITTED_TO_LP',  -- sent to LP, awaiting fill(s)
  'PARTIALLY_FILLED', -- at least one fill received, not yet complete
  'FILLED',           -- fully filled — OMS EXECUTION_FILLED(isComplete=true) sent
  'FAILED'            -- LP rejected or timed-out — OMS EXECUTION_FAILED sent
);

CREATE TABLE lp_executions (
  id                    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id              UUID        NOT NULL,      -- OMS order ID (FK conceptually to oms-service)
  user_id               UUID        NOT NULL,
  institution_id        UUID,
  lp_name               VARCHAR(50) NOT NULL,      -- e.g. 'SIMULATED', 'WINTERMUTE', 'B2C2'
  lp_order_id           VARCHAR(100),              -- assigned by LP on submit
  side                  VARCHAR(4)  NOT NULL CHECK (side IN ('BUY','SELL')),
  base_asset_symbol     VARCHAR(20) NOT NULL,
  quote_asset_symbol    VARCHAR(20) NOT NULL,
  target_base_amount    NUMERIC(36,18) NOT NULL,   -- from EXECUTION_SUBMITTED
  target_quote_amount   NUMERIC(36,18) NOT NULL,
  filled_base_amount    NUMERIC(36,18) NOT NULL DEFAULT 0,
  filled_quote_amount   NUMERIC(36,18) NOT NULL DEFAULT 0,
  fill_count            INT         NOT NULL DEFAULT 0,
  status                lp_execution_status NOT NULL DEFAULT 'PENDING',
  failure_reason        TEXT,
  submitted_to_lp_at    TIMESTAMPTZ,
  first_fill_at         TIMESTAMPTZ,
  fully_filled_at       TIMESTAMPTZ,
  failed_at             TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One active execution per OMS order (PENDING or SUBMITTED_TO_LP or PARTIALLY_FILLED).
-- FILLED / FAILED are terminal — historical rows remain for audit.
CREATE UNIQUE INDEX ux_lp_executions_order_active
  ON lp_executions (order_id)
  WHERE status IN ('PENDING', 'SUBMITTED_TO_LP', 'PARTIALLY_FILLED');

-- Fast lookup by lp_order_id (for fill callbacks from LP)
CREATE INDEX ix_lp_executions_lp_order_id ON lp_executions (lp_order_id) WHERE lp_order_id IS NOT NULL;

-- ── Fill events log ────────────────────────────────────────────────────────────
-- Append-only record of every partial fill received from LP.
CREATE TABLE lp_fill_events (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  lp_execution_id   UUID        NOT NULL REFERENCES lp_executions(id),
  fill_base_amount  NUMERIC(36,18) NOT NULL,
  fill_quote_amount NUMERIC(36,18) NOT NULL,
  is_final_fill     BOOLEAN     NOT NULL DEFAULT FALSE,
  lp_fill_id        VARCHAR(100),    -- LP's own fill event ID (for dedup)
  received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Immutability: LP fill events must never be updated or deleted (audit trail).
CREATE RULE lp_fill_events_no_update AS ON UPDATE TO lp_fill_events DO INSTEAD NOTHING;
CREATE RULE lp_fill_events_no_delete AS ON DELETE TO lp_fill_events DO INSTEAD NOTHING;

CREATE INDEX ix_lp_fill_events_execution ON lp_fill_events (lp_execution_id);

-- Trigger: keep updated_at current on lp_executions
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;
CREATE TRIGGER lp_executions_updated_at
  BEFORE UPDATE ON lp_executions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
