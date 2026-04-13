-- ============================================================
-- CASP Database Schema
-- File: 08_rfq_quote.sql
-- Module: M12 - RFQ & Quote Service
-- ============================================================

-- ── RFQ Requests ─────────────────────────────────────────────
CREATE TABLE rfq_requests (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES users(id),
  account_id        UUID REFERENCES accounts(id),    -- for institutional sub-accounts
  -- Trade intent
  base_asset_id     UUID NOT NULL REFERENCES assets(id),  -- asset being bought/sold
  quote_asset_id    UUID NOT NULL REFERENCES assets(id),  -- pricing currency (USDT, USD)
  side              TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  -- Amount specification (one of these must be set)
  base_amount       NUMERIC(36,18),                  -- amount of base asset
  quote_amount      NUMERIC(36,18),                  -- amount in quote currency
  -- Routing
  assigned_trader_id UUID REFERENCES users(id),      -- null = auto-assign / AI agent
  agent_type        TEXT CHECK (agent_type IN ('HUMAN','AI','HYBRID')),
  -- Risk check reference
  risk_decision_id  UUID REFERENCES risk_decisions(id),
  risk_result       risk_decision,
  -- Status
  status            TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN (
                      'PENDING','ASSIGNED','QUOTED','EXPIRED',
                      'CANCELLED','REJECTED_BY_RISK'
                    )),
  expires_at        TIMESTAMPTZ,
  -- Metadata
  client_notes      TEXT,
  source_channel    TEXT CHECK (source_channel IN ('WEB','MOBILE','TRADER_CONSOLE')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_rfq_user        ON rfq_requests(user_id, created_at DESC);
CREATE INDEX idx_rfq_status      ON rfq_requests(status);
CREATE INDEX idx_rfq_trader      ON rfq_requests(assigned_trader_id) WHERE assigned_trader_id IS NOT NULL;
CREATE INDEX idx_rfq_created_at  ON rfq_requests(created_at DESC);
SELECT create_updated_at_trigger('rfq_requests');

-- ── Quotes ────────────────────────────────────────────────────
-- Quote state machine:
-- draft_internal → issued → viewed → expired
--                         ↘ invalidated
--                         ↘ consumed → (order created)
--                         ↘ replaced → (by new quote)
CREATE TABLE quotes (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rfq_id            UUID NOT NULL REFERENCES rfq_requests(id),
  user_id           UUID NOT NULL REFERENCES users(id),
  account_id        UUID REFERENCES accounts(id),
  -- Pricing
  base_asset_id     UUID NOT NULL REFERENCES assets(id),
  quote_asset_id    UUID NOT NULL REFERENCES assets(id),
  side              TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  base_amount       NUMERIC(36,18) NOT NULL,
  quote_amount      NUMERIC(36,18) NOT NULL,
  price             NUMERIC(36,18) NOT NULL,         -- quote_amount / base_amount
  fee_amount        NUMERIC(36,18) NOT NULL DEFAULT 0,
  fee_currency_id   UUID REFERENCES assets(id),
  net_amount        NUMERIC(36,18) NOT NULL,          -- after fee
  -- TTL
  ttl_seconds       INT NOT NULL DEFAULT 60,          -- configurable via M20
  issued_at         TIMESTAMPTZ,
  expires_at        TIMESTAMPTZ,
  -- Status
  status            TEXT NOT NULL DEFAULT 'DRAFT_INTERNAL'
                    CHECK (status IN (
                      'DRAFT_INTERNAL','ISSUED','VIEWED','EXPIRED',
                      'INVALIDATED','CONSUMED','REPLACED'
                    )),
  replaced_by_id    UUID REFERENCES quotes(id),       -- if status = REPLACED
  invalidation_reason TEXT,
  consumed_at       TIMESTAMPTZ,
  -- Trader/agent
  created_by_trader UUID REFERENCES users(id),
  agent_type        TEXT CHECK (agent_type IN ('HUMAN','AI','HYBRID')),
  -- Version (for re-quotes)
  version           INT NOT NULL DEFAULT 1,
  -- Link to authorization
  authorization_id  UUID,                            -- set when consumed
  -- Link to order
  order_id          UUID,                            -- set after order creation
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_quotes_rfq        ON quotes(rfq_id);
CREATE INDEX idx_quotes_user       ON quotes(user_id, created_at DESC);
CREATE INDEX idx_quotes_status     ON quotes(status);
CREATE INDEX idx_quotes_expires    ON quotes(expires_at) WHERE status = 'ISSUED';
SELECT create_updated_at_trigger('quotes');

-- ── Quote Pricing Snapshots ───────────────────────────────────
-- ⚠️  IMMUTABLE. Written once at quote issuance, never updated.
-- Required for compliance and audit: preserves the exact market
-- data and pricing logic used at quote time.
CREATE TABLE quote_pricing_snapshots (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id          UUID NOT NULL REFERENCES quotes(id) UNIQUE,
  -- LP market data at time of quote
  lp_id             TEXT NOT NULL,                   -- LP identifier (masked in client view)
  lp_bid            NUMERIC(36,18),
  lp_ask            NUMERIC(36,18),
  lp_spread         NUMERIC(36,18),
  lp_data_timestamp TIMESTAMPTZ NOT NULL,
  -- Pricing inputs
  mid_price         NUMERIC(36,18) NOT NULL,
  markup_bps        NUMERIC(10,4) NOT NULL,           -- markup in basis points
  fee_bps           NUMERIC(10,4) NOT NULL,
  -- Final pricing
  final_price       NUMERIC(36,18) NOT NULL,
  raw_pricing_data  JSONB NOT NULL,                  -- complete pricing inputs snapshot
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
  -- NOTE: No updated_at - append-only
);

CREATE INDEX idx_pricing_snapshots_quote ON quote_pricing_snapshots(quote_id);
