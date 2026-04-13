-- ============================================================
-- CASP Database Schema
-- File: 00_extensions_and_types.sql
-- Purpose: Extensions, custom types, and shared enums
-- Database: PostgreSQL 15+
-- ============================================================

-- ── Extensions ──────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";      -- uuid_generate_v4()
CREATE EXTENSION IF NOT EXISTS "pgcrypto";       -- gen_random_uuid(), crypt()
CREATE EXTENSION IF NOT EXISTS "btree_gist";     -- exclusion constraints
CREATE EXTENSION IF NOT EXISTS "pg_trgm";        -- fuzzy text search on audit logs

-- ── Shared Enums ────────────────────────────────────────────

-- System modes (M20)
CREATE TYPE system_mode AS ENUM (
  'NORMAL',       -- Full capability
  'DEGRADED',     -- Partial LP/chain/notification limited
  'READ_ONLY',    -- No new RFQ/orders/withdrawals
  'EMERGENCY'     -- Halt all high-risk actions
);

-- Asset types
CREATE TYPE asset_type AS ENUM (
  'CRYPTO',
  'STABLECOIN',
  'FIAT'          -- reserved for future fiat on-ramp
);

-- Chain identifiers
CREATE TYPE chain_id AS ENUM (
  'ETHEREUM',
  'BITCOIN',
  'TRON',
  'SOLANA',
  'POLYGON',
  'BSC',
  'ARBITRUM'
  -- Extend as needed
);

-- Risk decision outcomes (M11)
CREATE TYPE risk_decision AS ENUM (
  'ALLOW',
  'DENY',
  'ON_HOLD',
  'REVIEW_REQUIRED',
  'LIMIT_EXCEEDED'
);

-- KYC/KYB status (M6)
CREATE TYPE kyc_status AS ENUM (
  'NOT_STARTED',
  'IN_PROGRESS',
  'PENDING_REVIEW',
  'APPROVED',
  'REJECTED',
  'SUSPENDED',
  'EXPIRED'
);

-- Notification channels (M18)
CREATE TYPE notification_channel AS ENUM (
  'EMAIL',
  'PUSH',
  'IN_APP',
  'SMS',
  'WEBHOOK'
);

-- Alert severity (M19)
CREATE TYPE alert_severity AS ENUM (
  'INFO',
  'LOW',
  'MEDIUM',
  'HIGH',
  'CRITICAL'
);

-- ── Shared Helper Function ───────────────────────────────────
-- Auto-set updated_at on UPDATE
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Macro to attach the trigger
CREATE OR REPLACE FUNCTION create_updated_at_trigger(tbl TEXT)
RETURNS VOID AS $$
BEGIN
  EXECUTE format(
    'CREATE TRIGGER trg_%s_updated_at
     BEFORE UPDATE ON %s
     FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
    tbl, tbl
  );
END;
$$ LANGUAGE plpgsql;
