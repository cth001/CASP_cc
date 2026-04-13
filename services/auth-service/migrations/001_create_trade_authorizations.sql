-- ============================================================
-- M13: Trade Authorization Service — Schema
-- Migration: 001_create_trade_authorizations.sql
-- ============================================================

-- Authorization method enum
CREATE TYPE auth_method AS ENUM ('TOTP', 'PIN', 'SMS_OTP');

-- Authorization status enum
CREATE TYPE authorization_status AS ENUM ('PENDING', 'CONFIRMED', 'DENIED', 'EXPIRED');

-- Reference type (extensible: QUOTE | WITHDRAWAL in future)
CREATE TYPE authorization_reference_type AS ENUM ('QUOTE', 'WITHDRAWAL');

-- ── Core Table ────────────────────────────────────────────────
CREATE TABLE trade_authorizations (
  id                 UUID                         PRIMARY KEY DEFAULT gen_random_uuid(),

  -- What is being authorized
  reference_id       UUID                         NOT NULL,
  reference_type     authorization_reference_type NOT NULL DEFAULT 'QUOTE',

  -- Who is authorizing
  user_id            UUID                         NOT NULL,
  institution_id     UUID,                        -- NULL for individual users

  -- State machine
  status             authorization_status         NOT NULL DEFAULT 'PENDING',

  -- Verification mechanics
  auth_method        auth_method                  NOT NULL DEFAULT 'TOTP',
  attempt_count      INT                          NOT NULL DEFAULT 0
                       CHECK (attempt_count >= 0),
  max_attempts       INT                          NOT NULL DEFAULT 3
                       CHECK (max_attempts > 0),

  -- Temporal
  expires_at         TIMESTAMPTZ                  NOT NULL,
  confirmed_at       TIMESTAMPTZ,
  denied_at          TIMESTAMPTZ,
  expired_at         TIMESTAMPTZ,
  denial_reason      VARCHAR(200),

  created_at         TIMESTAMPTZ                  NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ                  NOT NULL DEFAULT NOW(),

  -- Invariants
  CONSTRAINT chk_confirmed_has_time  CHECK (status != 'CONFIRMED' OR confirmed_at IS NOT NULL),
  CONSTRAINT chk_denied_has_time     CHECK (status != 'DENIED'    OR denied_at    IS NOT NULL),
  CONSTRAINT chk_expired_has_time    CHECK (status != 'EXPIRED'   OR expired_at   IS NOT NULL)
);

-- ── Indexes ───────────────────────────────────────────────────

-- Only ONE confirmed authorization per reference (prevents double-execution)
CREATE UNIQUE INDEX trade_authorizations_reference_confirmed_uidx
  ON trade_authorizations (reference_id)
  WHERE status = 'CONFIRMED';

-- Only ONE pending authorization per reference (idempotent create)
CREATE UNIQUE INDEX trade_authorizations_reference_pending_uidx
  ON trade_authorizations (reference_id)
  WHERE status = 'PENDING';

-- User lookup (list own authorizations)
CREATE INDEX trade_authorizations_user_id_idx
  ON trade_authorizations (user_id, created_at DESC);

-- Scheduler: fetch PENDING records that are past expires_at
CREATE INDEX trade_authorizations_expiry_idx
  ON trade_authorizations (expires_at)
  WHERE status = 'PENDING';

-- ── Auto-update updated_at ────────────────────────────────────
CREATE OR REPLACE FUNCTION update_trade_authorizations_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trade_authorizations_updated_at
  BEFORE UPDATE ON trade_authorizations
  FOR EACH ROW
  EXECUTE FUNCTION update_trade_authorizations_updated_at();

-- ── Comments ──────────────────────────────────────────────────
COMMENT ON TABLE trade_authorizations IS
  'M13: Per-trade authorization records. Each quote consumption requires '
  'an explicit PIN/TOTP confirmation (second factor for high-value actions). '
  'Unique partial indexes enforce: ≤1 PENDING and ≤1 CONFIRMED per reference_id.';

COMMENT ON COLUMN trade_authorizations.reference_id IS
  'Foreign key to the thing being authorized (e.g. quotes.id). Not a DB FK '
  'to avoid cross-service coupling; integrity enforced at application layer.';

COMMENT ON COLUMN trade_authorizations.attempt_count IS
  'Number of failed verification attempts so far. When attempt_count reaches '
  'max_attempts the authorization is automatically DENIED.';

COMMENT ON COLUMN trade_authorizations.denial_reason IS
  'Human-readable reason for denial: MAX_ATTEMPTS_EXCEEDED | USER_DENIED | SYSTEM_DENIED.';
