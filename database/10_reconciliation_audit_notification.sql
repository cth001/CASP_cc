-- ============================================================
-- CASP Database Schema
-- File: 10_reconciliation_audit_notification.sql
-- Modules: M16 (Reconciliation), M17 (Audit), M18 (Notification)
-- ============================================================

-- ═══════════════════════════════════════════════
-- M16: Reconciliation Engine
-- ═══════════════════════════════════════════════

-- ── Reconciliation Jobs ───────────────────────────────────────
CREATE TABLE recon_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recon_type      TEXT NOT NULL
                  CHECK (recon_type IN (
                    'CHAIN_VS_TRANSFER',         -- onchain vs Transfer Service
                    'TRANSFER_VS_LEDGER',        -- Transfer vs Ledger
                    'LEDGER_VS_EXECUTION',       -- Ledger vs Execution Router
                    'LEDGER_VS_CUSTODY',         -- Ledger vs Fireblocks wallet
                    'DAILY_BALANCE',             -- internal daily balance check
                    'MONTHLY_SUMMARY'            -- monthly P&L reconciliation
                  )),
  period_start    TIMESTAMPTZ NOT NULL,
  period_end      TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING','RUNNING','COMPLETED','FAILED')),
  total_records   INT,
  matched_count   INT,
  break_count     INT,
  run_by          UUID REFERENCES users(id),      -- null = scheduled/automated
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  error_message   TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_recon_jobs_type   ON recon_jobs(recon_type, period_start DESC);
CREATE INDEX idx_recon_jobs_status ON recon_jobs(status);

-- ── Reconciliation Breaks ─────────────────────────────────────
-- 8 break types as defined in PRD
CREATE TABLE recon_breaks (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  recon_job_id      UUID NOT NULL REFERENCES recon_jobs(id),
  break_type        TEXT NOT NULL
                    CHECK (break_type IN (
                      'TIMING_DIFFERENCE',
                      'MISSING_REFERENCE',
                      'AMOUNT_MISMATCH',
                      'DUPLICATE_RECORD',
                      'UNKNOWN_OWNERSHIP',
                      'STATUS_MISMATCH',
                      'EXTERNAL_MISMATCH',
                      'MANUAL_REVIEW_REQUIRED'
                    )),
  -- Source references
  source_a_type     TEXT NOT NULL,                -- e.g. 'LEDGER', 'ONCHAIN', 'EXECUTION'
  source_a_id       TEXT NOT NULL,                -- record ID in source A
  source_a_amount   NUMERIC(36,18),
  source_b_type     TEXT,                         -- may be null for MISSING_REFERENCE
  source_b_id       TEXT,
  source_b_amount   NUMERIC(36,18),
  -- Difference
  amount_diff       NUMERIC(36,18),
  asset_id          UUID REFERENCES assets(id),
  -- Classification
  severity          TEXT NOT NULL DEFAULT 'MEDIUM'
                    CHECK (severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  auto_resolvable   BOOLEAN NOT NULL DEFAULT FALSE,
  -- Resolution
  status            TEXT NOT NULL DEFAULT 'OPEN'
                    CHECK (status IN (
                      'OPEN','UNDER_REVIEW','RESOLVED_NO_ADJUSTMENT',
                      'RESOLVED_BY_LATE_SYNC','ADJUSTMENT_REQUESTED_NOT_EXECUTED',
                      'CLOSED_AS_TIMING_DIFFERENCE'
                    )),
  resolved_by       UUID REFERENCES users(id),
  resolved_at       TIMESTAMPTZ,
  resolution_notes  TEXT,
  case_id           UUID,                         -- links to recon_cases
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_recon_breaks_job     ON recon_breaks(recon_job_id);
CREATE INDEX idx_recon_breaks_status  ON recon_breaks(status);
CREATE INDEX idx_recon_breaks_type    ON recon_breaks(break_type);
CREATE INDEX idx_recon_breaks_created ON recon_breaks(created_at DESC);
SELECT create_updated_at_trigger('recon_breaks');

-- ── Reconciliation Cases ──────────────────────────────────────
CREATE TABLE recon_cases (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_number     TEXT NOT NULL UNIQUE,           -- human-readable: RC-2026-0001
  break_ids       UUID[] NOT NULL,                -- linked breaks
  assigned_to     UUID REFERENCES users(id),
  priority        TEXT NOT NULL DEFAULT 'NORMAL'
                  CHECK (priority IN ('LOW','NORMAL','HIGH','URGENT')),
  status          TEXT NOT NULL DEFAULT 'OPEN'
                  CHECK (status IN ('OPEN','IN_PROGRESS','PENDING_APPROVAL',
                                    'RESOLVED','CLOSED','ESCALATED')),
  resolution_type TEXT,
  resolution_notes TEXT,
  -- Audit
  opened_by       UUID REFERENCES users(id),
  closed_by       UUID REFERENCES users(id),
  opened_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_recon_cases_status ON recon_cases(status);
SELECT create_updated_at_trigger('recon_cases');


-- ═══════════════════════════════════════════════
-- M17: Audit & Reporting Service
-- ═══════════════════════════════════════════════

-- ── Audit Events ──────────────────────────────────────────────
-- ⚠️  APPEND-ONLY. No UPDATE or DELETE.
CREATE TABLE audit_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 5 audit categories
  category        TEXT NOT NULL
                  CHECK (category IN (
                    'SECURITY_ACCESS',           -- login, MFA, IP events
                    'CLIENT_VERIFICATION',       -- KYC/KYB state changes
                    'CONTROL_COMPLIANCE',        -- risk rule changes, config changes
                    'TRANSACTION_EXECUTION',     -- RFQ, quote, order, transfer events
                    'FINANCIAL_RECONCILIATION'   -- recon results, ledger events
                  )),
  event_code      TEXT NOT NULL,                 -- e.g. 'USER_LOGIN', 'KYC_APPROVED'
  -- Actor
  actor_type      TEXT NOT NULL
                  CHECK (actor_type IN ('USER','SYSTEM','SERVICE','EXTERNAL')),
  actor_id        UUID,                          -- user_id or null for system
  actor_service   TEXT,                          -- service name for SYSTEM/SERVICE
  -- Subject
  subject_type    TEXT,                          -- 'USER', 'ORDER', 'TRANSFER', etc.
  subject_id      UUID,
  -- Event data
  description     TEXT NOT NULL,
  before_state    JSONB,                         -- state before event
  after_state     JSONB,                         -- state after event
  metadata        JSONB,                         -- additional context
  -- Source evidence
  source_service  TEXT NOT NULL,
  source_ref_type TEXT,
  source_ref_id   UUID,
  -- Request context
  ip_address      INET,
  user_agent      TEXT,
  request_id      UUID,
  -- Retention
  retention_tag   TEXT NOT NULL DEFAULT 'STANDARD_5Y',
  -- Timestamps
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ingested_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
  -- NOTE: No updated_at - append-only
);

-- Prevent updates/deletes
CREATE OR REPLACE RULE audit_no_update AS
  ON UPDATE TO audit_events DO INSTEAD NOTHING;
CREATE OR REPLACE RULE audit_no_delete AS
  ON DELETE TO audit_events DO INSTEAD NOTHING;

CREATE INDEX idx_audit_events_category  ON audit_events(category, occurred_at DESC);
CREATE INDEX idx_audit_events_actor     ON audit_events(actor_id, occurred_at DESC);
CREATE INDEX idx_audit_events_subject   ON audit_events(subject_type, subject_id);
CREATE INDEX idx_audit_events_code      ON audit_events(event_code);
CREATE INDEX idx_audit_events_occurred  ON audit_events(occurred_at DESC);
-- Partition by month for large tables (recommended for production)
-- CREATE TABLE audit_events_2026_04 PARTITION OF audit_events
--   FOR VALUES FROM ('2026-04-01') TO ('2026-05-01');

-- ── Report Snapshots ──────────────────────────────────────────
-- ⚠️  IMMUTABLE once generated. Reports are point-in-time snapshots.
CREATE TABLE report_snapshots (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_type       TEXT NOT NULL,               -- e.g. 'DAILY_TRADE_SUMMARY', 'MONTHLY_RECON'
  report_code       TEXT NOT NULL,               -- human-readable: RPT-2026-04-001
  period_start      DATE NOT NULL,
  period_end        DATE NOT NULL,
  -- Report content
  content           JSONB NOT NULL,              -- structured report data
  file_ref          TEXT,                        -- OSS path to PDF/Excel export
  file_hash         TEXT,                        -- SHA-256 of file for integrity
  -- Metadata
  generated_by      UUID REFERENCES users(id),  -- null = scheduled
  approved_by       UUID REFERENCES users(id),
  approved_at       TIMESTAMPTZ,
  generated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Access control
  accessible_roles  TEXT[] NOT NULL,             -- roles that can view this report
  UNIQUE (report_type, period_start, period_end)
);

CREATE INDEX idx_report_snapshots_type ON report_snapshots(report_type, period_start DESC);

-- ── Export Requests ───────────────────────────────────────────
CREATE TABLE export_requests (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by    UUID NOT NULL REFERENCES users(id),
  export_type     TEXT NOT NULL,
  -- Scope filters
  filters         JSONB NOT NULL,               -- date range, asset, user_id, etc.
  -- Status
  status          TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING','PROCESSING','COMPLETED','FAILED','REJECTED')),
  rejection_reason TEXT,
  -- Output
  file_ref        TEXT,                          -- OSS path
  file_hash       TEXT,
  row_count       INT,
  -- Approval (required for sensitive exports)
  approved_by     UUID REFERENCES users(id),
  approved_at     TIMESTAMPTZ,
  -- Timestamps
  completed_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_export_requests_user   ON export_requests(requested_by);
CREATE INDEX idx_export_requests_status ON export_requests(status);
SELECT create_updated_at_trigger('export_requests');


-- ═══════════════════════════════════════════════
-- M18: Notification Service
-- ═══════════════════════════════════════════════

-- ── Notification Templates ────────────────────────────────────
CREATE TABLE notification_templates (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_code   TEXT NOT NULL,                 -- e.g. 'DEPOSIT_CREDITED'
  channel         notification_channel NOT NULL,
  language        TEXT NOT NULL DEFAULT 'en',    -- ISO 639-1: 'en', 'fil'
  version         INT NOT NULL DEFAULT 1,
  -- Content
  subject         TEXT,                          -- for email
  body_template   TEXT NOT NULL,                 -- Handlebars/Mustache template
  -- Masking rules
  masked_fields   TEXT[],                        -- fields to mask: ['lp_id', 'venue']
  -- Metadata
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  approved_by     UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (template_code, channel, language, version)
);

CREATE INDEX idx_notif_templates_code ON notification_templates(template_code, channel, language)
  WHERE is_active = TRUE;
SELECT create_updated_at_trigger('notification_templates');

-- ── Notification Deliveries ───────────────────────────────────
CREATE TABLE notification_deliveries (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES users(id),
  channel           notification_channel NOT NULL,
  template_id       UUID NOT NULL REFERENCES notification_templates(id),
  -- Event context
  event_type        TEXT NOT NULL,               -- 'DEPOSIT_CREDITED', 'ORDER_FILLED', etc.
  reference_type    TEXT,
  reference_id      UUID,
  -- Content (rendered, with masking applied)
  subject           TEXT,
  body              TEXT NOT NULL,
  -- Recipient
  recipient_address TEXT NOT NULL,               -- email, phone, push_token, webhook_url
  -- Delivery status machine: PENDING → SENT → DELIVERED → FAILED → RETRYING → ABANDONED
  status            TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN (
                      'PENDING','SENT','DELIVERED','FAILED','RETRYING','ABANDONED'
                    )),
  failure_reason    TEXT,
  retry_count       INT NOT NULL DEFAULT 0,
  max_retries       INT NOT NULL DEFAULT 3,
  next_retry_at     TIMESTAMPTZ,
  -- Provider response
  provider_message_id TEXT,                      -- FCM/SES/SMS provider ID
  provider_response   JSONB,
  -- Timestamps
  sent_at           TIMESTAMPTZ,
  delivered_at      TIMESTAMPTZ,
  failed_at         TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_notif_deliveries_user    ON notification_deliveries(user_id, created_at DESC);
CREATE INDEX idx_notif_deliveries_status  ON notification_deliveries(status);
CREATE INDEX idx_notif_deliveries_retry   ON notification_deliveries(next_retry_at)
  WHERE status = 'RETRYING';
CREATE INDEX idx_notif_deliveries_ref     ON notification_deliveries(reference_type, reference_id);
SELECT create_updated_at_trigger('notification_deliveries');
