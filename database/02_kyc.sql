-- ============================================================
-- CASP Database Schema
-- File: 02_kyc.sql
-- Module: M6 - KYC / Suitability Orchestrator
-- ============================================================

-- ── KYC Applications (Individual) ───────────────────────────
CREATE TABLE kyc_applications (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               UUID NOT NULL REFERENCES users(id),
  status                kyc_status NOT NULL DEFAULT 'NOT_STARTED',
  sumsub_applicant_id   TEXT UNIQUE,              -- Sumsub external ID
  sumsub_review_result  JSONB,                    -- raw Sumsub response snapshot
  rejection_reason      TEXT,
  rejection_labels      TEXT[],                  -- Sumsub rejection labels
  -- Document info (metadata only; files stored in OSS)
  id_type               TEXT,                    -- PASSPORT, NATIONAL_ID, DRIVER_LICENSE
  id_number_hash        TEXT,                    -- hashed for duplicate detection
  id_expiry_date        DATE,
  nationality           CHAR(2),                 -- ISO 3166-1 alpha-2
  date_of_birth         DATE,
  -- Internal review
  reviewed_by           UUID REFERENCES users(id),
  reviewed_at           TIMESTAMPTZ,
  review_notes          TEXT,
  -- State timestamps
  submitted_at          TIMESTAMPTZ,
  approved_at           TIMESTAMPTZ,
  rejected_at           TIMESTAMPTZ,
  expired_at            TIMESTAMPTZ,
  -- Metadata
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_kyc_user_id        ON kyc_applications(user_id);
CREATE INDEX idx_kyc_status         ON kyc_applications(status);
CREATE INDEX idx_kyc_sumsub_id      ON kyc_applications(sumsub_applicant_id);
SELECT create_updated_at_trigger('kyc_applications');

-- ── KYC State Transitions (audit trail) ──────────────────────
CREATE TABLE kyc_state_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id  UUID NOT NULL REFERENCES kyc_applications(id),
  from_status     kyc_status,
  to_status       kyc_status NOT NULL,
  triggered_by    TEXT NOT NULL,          -- 'SUMSUB_WEBHOOK', 'OPS_MANUAL', 'SYSTEM'
  actor_id        UUID REFERENCES users(id),
  reason          TEXT,
  metadata        JSONB,                  -- sumsub webhook payload snapshot
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_kyc_events_application ON kyc_state_events(application_id);
CREATE INDEX idx_kyc_events_occurred    ON kyc_state_events(occurred_at);

-- ── KYB Applications (Institution) ───────────────────────────
CREATE TABLE kyb_applications (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id        UUID NOT NULL REFERENCES institutions(id),
  status                kyc_status NOT NULL DEFAULT 'NOT_STARTED',
  sumsub_applicant_id   TEXT UNIQUE,
  sumsub_review_result  JSONB,
  rejection_reason      TEXT,
  -- Corporate documents (metadata; actual files in OSS)
  business_type         TEXT,            -- CORPORATION, LLC, PARTNERSHIP, etc.
  incorporation_country CHAR(2),
  incorporation_date    DATE,
  -- UBO (Ultimate Beneficial Owner) info
  ubo_data              JSONB,           -- array of UBO declarations
  -- Internal review
  reviewed_by           UUID REFERENCES users(id),
  reviewed_at           TIMESTAMPTZ,
  review_notes          TEXT,
  -- State timestamps
  submitted_at          TIMESTAMPTZ,
  approved_at           TIMESTAMPTZ,
  rejected_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_kyb_institution  ON kyb_applications(institution_id);
CREATE INDEX idx_kyb_status       ON kyb_applications(status);
SELECT create_updated_at_trigger('kyb_applications');

-- ── Suitability Assessments ───────────────────────────────────
CREATE TABLE suitability_assessments (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id),
  version         INT NOT NULL DEFAULT 1,        -- questionnaire version
  responses       JSONB NOT NULL,                -- Q&A pairs
  score           NUMERIC(5,2),                  -- computed suitability score
  result          TEXT                           -- SUITABLE, NOT_SUITABLE, CONDITIONAL
                  CHECK (result IN ('SUITABLE','NOT_SUITABLE','CONDITIONAL')),
  expires_at      TIMESTAMPTZ,                   -- re-assessment trigger date
  assessed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_suitability_user    ON suitability_assessments(user_id);
CREATE INDEX idx_suitability_result  ON suitability_assessments(result);
