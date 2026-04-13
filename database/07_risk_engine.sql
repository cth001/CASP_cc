-- ============================================================
-- CASP Database Schema
-- File: 07_risk_engine.sql
-- Module: M11 - Risk & Limit Engine
-- ============================================================

-- ── Risk Rule Definitions ─────────────────────────────────────
CREATE TABLE risk_rules (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_code       TEXT NOT NULL UNIQUE,        -- e.g. 'MAX_SINGLE_WITHDRAWAL_USD'
  rule_type       TEXT NOT NULL
                  CHECK (rule_type IN (
                    'VELOCITY','FREQUENCY','AMOUNT_LIMIT',
                    'ADDRESS_SCREENING','KYC_STATUS','SUITABILITY',
                    'ACCOUNT_STATUS','GEO_RESTRICTION'
                  )),
  description     TEXT NOT NULL,
  -- Control points where this rule is applied
  applies_to      TEXT[] NOT NULL,             -- ['RFQ_PRE_CHECK','WITHDRAWAL_PRE_CHECK',
                                               --  'POST_DEPOSIT_REVIEW','ONBOARDING']
  -- Rule parameters (stored as JSONB for flexibility)
  parameters      JSONB NOT NULL,
  -- Outcome when triggered
  outcome         risk_decision NOT NULL,
  -- Targeting
  user_tier       TEXT,                        -- null = applies to all tiers
  asset_id        UUID REFERENCES assets(id),  -- null = applies to all assets
  chain           chain_id,                    -- null = applies to all chains
  -- Versioning
  version         INT NOT NULL DEFAULT 1,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  -- Approval chain for high-risk rule changes
  approved_by     UUID REFERENCES users(id),
  approved_at     TIMESTAMPTZ,
  created_by      UUID NOT NULL REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_risk_rules_active    ON risk_rules(rule_type) WHERE is_active = TRUE;
CREATE INDEX idx_risk_rules_applies   ON risk_rules USING GIN(applies_to);
SELECT create_updated_at_trigger('risk_rules');

-- ── Risk Rule Version History ─────────────────────────────────
CREATE TABLE risk_rule_versions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id         UUID NOT NULL REFERENCES risk_rules(id),
  version         INT NOT NULL,
  parameters      JSONB NOT NULL,              -- snapshot of parameters at this version
  changed_by      UUID NOT NULL REFERENCES users(id),
  change_reason   TEXT NOT NULL,
  approved_by     UUID REFERENCES users(id),
  approved_at     TIMESTAMPTZ,
  effective_at    TIMESTAMPTZ NOT NULL,
  superseded_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_rule_versions_rule ON risk_rule_versions(rule_id, version DESC);

-- ── Limit Configurations ──────────────────────────────────────
CREATE TABLE limit_configs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name              TEXT NOT NULL UNIQUE,       -- e.g. 'TIER1_DAILY_WITHDRAW_USD'
  user_tier         TEXT,                       -- null = default for all
  asset_id          UUID REFERENCES assets(id), -- null = USD equivalent
  limit_type        TEXT NOT NULL
                    CHECK (limit_type IN (
                      'SINGLE_TRADE_MAX','DAILY_TRADE_MAX','MONTHLY_TRADE_MAX',
                      'SINGLE_WITHDRAW_MAX','DAILY_WITHDRAW_MAX','MONTHLY_WITHDRAW_MAX',
                      'DAILY_WITHDRAW_COUNT','RFQ_RATE_PER_MINUTE'
                    )),
  limit_value       NUMERIC(36,18) NOT NULL,
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  approved_by       UUID REFERENCES users(id),
  created_by        UUID NOT NULL REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

SELECT create_updated_at_trigger('limit_configs');

-- ── Risk Decisions (audit log of every risk check) ───────────
CREATE TABLE risk_decisions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  control_point     TEXT NOT NULL
                    CHECK (control_point IN (
                      'RFQ_PRE_CHECK','QUOTE_CONFIRM_CHECK',
                      'WITHDRAWAL_PRE_CHECK','POST_DEPOSIT_REVIEW',
                      'ONBOARDING'
                    )),
  reference_type    TEXT NOT NULL,              -- 'RFQ', 'WITHDRAWAL', 'DEPOSIT', 'ONBOARDING'
  reference_id      UUID NOT NULL,
  user_id           UUID NOT NULL REFERENCES users(id),
  decision          risk_decision NOT NULL,
  -- Rules evaluated
  rules_evaluated   JSONB NOT NULL,             -- [{rule_code, outcome, reason}]
  triggered_rules   TEXT[],                    -- rule_codes that triggered
  -- Velocity/frequency data at decision time
  velocity_snapshot JSONB,                      -- {daily_withdraw_usd: X, rfq_count_1m: Y}
  -- Result details
  denial_reason     TEXT,
  hold_reason       TEXT,
  decided_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  -- NOTE: Append-only, no updates
);

CREATE INDEX idx_risk_decisions_ref     ON risk_decisions(reference_type, reference_id);
CREATE INDEX idx_risk_decisions_user    ON risk_decisions(user_id, decided_at DESC);
CREATE INDEX idx_risk_decisions_point   ON risk_decisions(control_point, decided_at DESC);
CREATE INDEX idx_risk_decisions_outcome ON risk_decisions(decision);

-- ── Velocity Counters ─────────────────────────────────────────
-- Rolling-window counters for velocity/frequency checks.
-- Updated atomically with every relevant transaction.
CREATE TABLE velocity_counters (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id),
  counter_type    TEXT NOT NULL
                  CHECK (counter_type IN (
                    'DAILY_WITHDRAW_USD','MONTHLY_WITHDRAW_USD',
                    'DAILY_WITHDRAW_COUNT','MONTHLY_WITHDRAW_COUNT',
                    'DAILY_TRADE_USD','MONTHLY_TRADE_USD',
                    'RFQ_COUNT_1MIN','RFQ_COUNT_1HOUR'
                  )),
  window_start    TIMESTAMPTZ NOT NULL,         -- start of the current window
  window_end      TIMESTAMPTZ NOT NULL,         -- end of the current window
  value           NUMERIC(36,18) NOT NULL DEFAULT 0,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, counter_type, window_start)
);

CREATE INDEX idx_velocity_user_type ON velocity_counters(user_id, counter_type, window_end DESC);

-- ── Address Screening Results ─────────────────────────────────
CREATE TABLE address_screening_results (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  address           TEXT NOT NULL,
  chain             chain_id NOT NULL,
  provider          TEXT NOT NULL,               -- 'CHAINALYSIS', 'ELLIPTIC', 'INTERNAL'
  risk_score        NUMERIC(5,2),
  risk_labels       TEXT[],                     -- ['SANCTIONED','DARKNET','HIGH_RISK']
  is_blocked        BOOLEAN NOT NULL DEFAULT FALSE,
  screening_data    JSONB,                       -- raw provider response
  screened_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at        TIMESTAMPTZ,                 -- re-screen after expiry
  UNIQUE (address, chain, provider)
);

CREATE INDEX idx_screening_address  ON address_screening_results(address, chain);
CREATE INDEX idx_screening_blocked  ON address_screening_results(is_blocked) WHERE is_blocked = TRUE;
