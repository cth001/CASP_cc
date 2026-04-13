-- ============================================================
-- CASP Database Schema
-- File: 09_authorization_oms_execution.sql
-- Modules: M13 (Authorization), M14 (OMS), M15 (Execution Router)
-- ============================================================

-- ═══════════════════════════════════════════════
-- M13: Trade Authorization Service
-- ═══════════════════════════════════════════════

-- Authorization state machine:
-- pending → confirmed → consumed
--         ↘ denied
--         ↘ expired
--         ↘ invalidated
CREATE TABLE authorizations (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id          UUID NOT NULL REFERENCES quotes(id),
  user_id           UUID NOT NULL REFERENCES users(id),
  account_id        UUID REFERENCES accounts(id),
  -- PIN verification
  pin_verified      BOOLEAN NOT NULL DEFAULT FALSE,
  pin_verified_at   TIMESTAMPTZ,
  pin_attempt_count INT NOT NULL DEFAULT 0,
  pin_locked_until  TIMESTAMPTZ,
  -- Risk check at authorization time
  risk_decision_id  UUID REFERENCES risk_decisions(id),
  risk_result       risk_decision,
  -- Status
  status            TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN (
                      'PENDING','CONFIRMED','DENIED','EXPIRED','INVALIDATED','CONSUMED'
                    )),
  denial_reason     TEXT,
  invalidation_reason TEXT,
  consumed_at       TIMESTAMPTZ,                      -- when OMS consumed it
  order_id          UUID,                            -- set after OMS creates order
  -- TTL (inherits from quote TTL)
  expires_at        TIMESTAMPTZ NOT NULL,
  confirmed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- ⚠️  Only ONE active authorization per quote at any time
  UNIQUE (quote_id)                                  -- prevents duplicate authorizations
);

CREATE INDEX idx_authorizations_quote  ON authorizations(quote_id);
CREATE INDEX idx_authorizations_user   ON authorizations(user_id);
CREATE INDEX idx_authorizations_status ON authorizations(status);
CREATE INDEX idx_authorizations_order  ON authorizations(order_id) WHERE order_id IS NOT NULL;
SELECT create_updated_at_trigger('authorizations');


-- ═══════════════════════════════════════════════
-- M14: Order Management Service
-- ═══════════════════════════════════════════════

-- Order state machine (12 states):
-- created → risk_checked → authorized → frozen → ready_for_execution
-- → executing → partial_fill → filled → settled
-- → completed | failed | cancelled
CREATE TABLE orders (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Source references (strict chain)
  quote_id              UUID NOT NULL REFERENCES quotes(id),
  authorization_id      UUID NOT NULL REFERENCES authorizations(id),
  user_id               UUID NOT NULL REFERENCES users(id),
  account_id            UUID REFERENCES accounts(id),
  -- Trade details (copied from quote at order creation - immutable)
  base_asset_id         UUID NOT NULL REFERENCES assets(id),
  quote_asset_id        UUID NOT NULL REFERENCES assets(id),
  side                  TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  base_amount           NUMERIC(36,18) NOT NULL,
  quote_amount          NUMERIC(36,18) NOT NULL,
  price                 NUMERIC(36,18) NOT NULL,
  fee_amount            NUMERIC(36,18) NOT NULL,
  net_amount            NUMERIC(36,18) NOT NULL,
  -- Status
  status                TEXT NOT NULL DEFAULT 'CREATED'
                        CHECK (status IN (
                          'CREATED','RISK_CHECKED','AUTHORIZED','FROZEN',
                          'READY_FOR_EXECUTION','EXECUTING','PARTIAL_FILL',
                          'FILLED','SETTLED','COMPLETED','FAILED','CANCELLED'
                        )),
  cancellation_reason   TEXT,
  failure_reason        TEXT,
  -- Execution tracking
  execution_id          UUID,                        -- links to executions.id
  executed_base_amount  NUMERIC(36,18),              -- actual filled amount
  executed_quote_amount NUMERIC(36,18),              -- actual cost
  average_price         NUMERIC(36,18),              -- weighted average fill price
  -- Ledger references
  freeze_entry_id       UUID,                        -- ledger freeze entry
  settlement_entry_id   UUID,                        -- ledger settlement entry
  -- Risk reference
  risk_decision_id      UUID REFERENCES risk_decisions(id),
  -- State timestamps
  risk_checked_at       TIMESTAMPTZ,
  authorized_at         TIMESTAMPTZ,
  frozen_at             TIMESTAMPTZ,
  ready_at              TIMESTAMPTZ,
  executing_at          TIMESTAMPTZ,
  filled_at             TIMESTAMPTZ,
  settled_at            TIMESTAMPTZ,
  completed_at          TIMESTAMPTZ,
  failed_at             TIMESTAMPTZ,
  cancelled_at          TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_orders_user       ON orders(user_id, created_at DESC);
CREATE INDEX idx_orders_account    ON orders(account_id) WHERE account_id IS NOT NULL;
CREATE INDEX idx_orders_status     ON orders(status);
CREATE INDEX idx_orders_quote      ON orders(quote_id);
CREATE INDEX idx_orders_auth       ON orders(authorization_id);
CREATE INDEX idx_orders_created_at ON orders(created_at DESC);
SELECT create_updated_at_trigger('orders');

-- ── Order State Events ────────────────────────────────────────
CREATE TABLE order_state_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      UUID NOT NULL REFERENCES orders(id),
  from_status   TEXT,
  to_status     TEXT NOT NULL,
  actor         TEXT NOT NULL,               -- service name: 'omsService', 'riskEngine'
  reason        TEXT,
  metadata      JSONB,
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_order_events_order     ON order_state_events(order_id);
CREATE INDEX idx_order_events_occurred  ON order_state_events(occurred_at);


-- ═══════════════════════════════════════════════
-- M15: Execution Router / LP Adapter
-- ═══════════════════════════════════════════════

-- ── LP Configurations ─────────────────────────────────────────
CREATE TABLE lp_configs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lp_code           TEXT NOT NULL UNIQUE,      -- internal LP identifier
  lp_name           TEXT NOT NULL,
  is_default        BOOLEAN NOT NULL DEFAULT FALSE,
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  -- Supported asset pairs
  supported_pairs   JSONB,                      -- [{base_asset, quote_asset}]
  -- Connection config (encrypted/referenced from Vault)
  api_endpoint      TEXT NOT NULL,
  credentials_ref   TEXT NOT NULL,             -- Vault secret path
  -- Routing params
  timeout_ms        INT NOT NULL DEFAULT 5000,
  max_retry         INT NOT NULL DEFAULT 3,
  -- Health
  last_health_check TIMESTAMPTZ,
  health_status     TEXT DEFAULT 'UNKNOWN'
                    CHECK (health_status IN ('HEALTHY','DEGRADED','UNHEALTHY','UNKNOWN')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

SELECT create_updated_at_trigger('lp_configs');

-- ── Executions ────────────────────────────────────────────────
CREATE TABLE executions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id              UUID NOT NULL REFERENCES orders(id),
  lp_id                 UUID NOT NULL REFERENCES lp_configs(id),
  -- External order reference from LP
  external_order_id     TEXT,                   -- LP's order ID
  external_status       TEXT,                   -- LP's reported status
  -- Amounts
  requested_base_amount NUMERIC(36,18) NOT NULL,
  requested_price       NUMERIC(36,18) NOT NULL,
  -- Execution result
  executed_base_amount  NUMERIC(36,18) DEFAULT 0,
  executed_quote_amount NUMERIC(36,18) DEFAULT 0,
  average_price         NUMERIC(36,18),
  is_partial            BOOLEAN NOT NULL DEFAULT FALSE,
  -- Status
  status                TEXT NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN (
                          'PENDING','SUBMITTED','PARTIAL','FILLED',
                          'FAILED','TIMED_OUT','CANCELLED'
                        )),
  failure_reason        TEXT,
  -- Retry tracking
  attempt_count         INT NOT NULL DEFAULT 1,
  previous_execution_id UUID REFERENCES executions(id), -- if this is a retry/continuation
  -- Timestamps
  submitted_at          TIMESTAMPTZ,
  filled_at             TIMESTAMPTZ,
  failed_at             TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_executions_order    ON executions(order_id);
CREATE INDEX idx_executions_lp       ON executions(lp_id);
CREATE INDEX idx_executions_ext_id   ON executions(external_order_id) WHERE external_order_id IS NOT NULL;
CREATE INDEX idx_executions_status   ON executions(status);
SELECT create_updated_at_trigger('executions');

-- ── Execution Fills ───────────────────────────────────────────
-- Individual fill events from LP (for partial fills)
CREATE TABLE execution_fills (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id    UUID NOT NULL REFERENCES executions(id),
  order_id        UUID NOT NULL REFERENCES orders(id),
  -- Fill details
  fill_id         TEXT,                        -- LP's fill/trade ID
  base_amount     NUMERIC(36,18) NOT NULL,
  quote_amount    NUMERIC(36,18) NOT NULL,
  price           NUMERIC(36,18) NOT NULL,
  fee             NUMERIC(36,18) NOT NULL DEFAULT 0,
  is_final_fill   BOOLEAN NOT NULL DEFAULT FALSE,
  -- Raw LP data
  lp_data         JSONB,
  filled_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_fills_execution ON execution_fills(execution_id);
CREATE INDEX idx_fills_order     ON execution_fills(order_id);
