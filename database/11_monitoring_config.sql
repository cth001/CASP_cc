-- ============================================================
-- CASP Database Schema
-- File: 11_monitoring_config.sql
-- Modules: M19 (Monitoring/SIEM), M20 (Config/Feature Flag)
-- ============================================================

-- ═══════════════════════════════════════════════
-- M19: Monitoring / Alerting / SIEM
-- ═══════════════════════════════════════════════

-- ── Alert Rules ───────────────────────────────────────────────
CREATE TABLE alert_rules (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_name       TEXT NOT NULL UNIQUE,
  rule_type       TEXT NOT NULL
                  CHECK (rule_type IN (
                    'SYSTEM_METRIC',        -- CPU, memory, latency
                    'SECURITY_EVENT',       -- suspicious login, privilege change
                    'BUSINESS_ANOMALY'      -- quote failure spike, recon break surge
                  )),
  severity        alert_severity NOT NULL,
  -- Condition (stored as structured config)
  condition       JSONB NOT NULL,           -- {metric, operator, threshold, window_seconds}
  -- Actions
  creates_incident BOOLEAN NOT NULL DEFAULT FALSE,  -- HIGH/CRITICAL auto-create
  notify_channels TEXT[],                  -- roles/channels to notify
  -- Mode linkage (M20)
  trigger_mode_switch system_mode,         -- if set, triggers system mode change
  -- Status
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

SELECT create_updated_at_trigger('alert_rules');

-- ── Alert Events ──────────────────────────────────────────────
-- Append-only log of triggered alerts
CREATE TABLE alert_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id         UUID NOT NULL REFERENCES alert_rules(id),
  severity        alert_severity NOT NULL,
  title           TEXT NOT NULL,
  description     TEXT NOT NULL,
  -- Metric values at trigger time
  trigger_value   NUMERIC,
  threshold_value NUMERIC,
  -- Context
  affected_service TEXT,
  affected_user_id UUID REFERENCES users(id),
  metadata        JSONB,
  -- Incident
  incident_id     UUID,                    -- set if this created/linked an incident
  -- Resolution
  resolved_at     TIMESTAMPTZ,
  triggered_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_alert_events_rule      ON alert_events(rule_id);
CREATE INDEX idx_alert_events_severity  ON alert_events(severity, triggered_at DESC);
CREATE INDEX idx_alert_events_incident  ON alert_events(incident_id) WHERE incident_id IS NOT NULL;
CREATE INDEX idx_alert_events_triggered ON alert_events(triggered_at DESC);

-- ── Incident Cases ────────────────────────────────────────────
-- Created automatically for HIGH/CRITICAL alerts
CREATE TABLE incident_cases (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_number TEXT NOT NULL UNIQUE,    -- INC-2026-0001
  title           TEXT NOT NULL,
  severity        alert_severity NOT NULL,
  -- Ownership
  owner_id        UUID REFERENCES users(id),
  team            TEXT,                    -- 'TECH', 'OPS', 'SECURITY'
  -- Status
  status          TEXT NOT NULL DEFAULT 'OPEN'
                  CHECK (status IN ('OPEN','IN_PROGRESS','RESOLVED','CLOSED','ESCALATED')),
  -- Root cause
  root_cause      TEXT,
  resolution      TEXT,
  -- System mode impact
  triggered_mode_switch system_mode,
  -- Timeline (append new entries to timeline JSONB array)
  timeline        JSONB NOT NULL DEFAULT '[]',
  -- Timestamps
  detected_at     TIMESTAMPTZ NOT NULL,
  acknowledged_at TIMESTAMPTZ,
  resolved_at     TIMESTAMPTZ,
  closed_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_incidents_status   ON incident_cases(status);
CREATE INDEX idx_incidents_severity ON incident_cases(severity, detected_at DESC);
SELECT create_updated_at_trigger('incident_cases');


-- ═══════════════════════════════════════════════
-- M20: Configuration / Feature Flag / System Control
-- ═══════════════════════════════════════════════

-- ── Config Entries ────────────────────────────────────────────
CREATE TABLE config_entries (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  config_key      TEXT NOT NULL UNIQUE,    -- e.g. 'quote.ttl_seconds', 'eth.confirmations'
  config_group    TEXT NOT NULL,           -- 'QUOTE', 'CHAIN', 'RISK', 'NOTIFICATION', etc.
  value           JSONB NOT NULL,          -- supports string, number, boolean, array, object
  value_type      TEXT NOT NULL
                  CHECK (value_type IN ('STRING','INTEGER','DECIMAL','BOOLEAN','JSON')),
  description     TEXT,
  -- Version control
  version         INT NOT NULL DEFAULT 1,
  -- Approval (high-risk configs require approval)
  is_high_risk    BOOLEAN NOT NULL DEFAULT FALSE,
  approved_by     UUID REFERENCES users(id),
  approved_at     TIMESTAMPTZ,
  approval_ref    TEXT,                    -- ticket/request reference
  -- Status
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  -- Who changed it
  updated_by      UUID REFERENCES users(id),
  created_by      UUID NOT NULL REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_config_key    ON config_entries(config_key) WHERE is_active = TRUE;
CREATE INDEX idx_config_group  ON config_entries(config_group) WHERE is_active = TRUE;
SELECT create_updated_at_trigger('config_entries');

-- ── Config Version History ─────────────────────────────────────
-- ⚠️  Append-only. Full audit trail of config changes.
CREATE TABLE config_versions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  config_id       UUID NOT NULL REFERENCES config_entries(id),
  version         INT NOT NULL,
  previous_value  JSONB NOT NULL,
  new_value       JSONB NOT NULL,
  change_reason   TEXT NOT NULL,
  changed_by      UUID NOT NULL REFERENCES users(id),
  approved_by     UUID REFERENCES users(id),
  effective_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_config_versions_config ON config_versions(config_id, version DESC);

-- ── Feature Flags ─────────────────────────────────────────────
CREATE TABLE feature_flags (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  flag_key        TEXT NOT NULL UNIQUE,    -- e.g. 'trading.rfq_enabled'
  description     TEXT,
  -- Default state
  default_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  -- Scope-based overrides
  overrides       JSONB NOT NULL DEFAULT '[]',
  -- [{scope_type: 'USER'|'ACCOUNT'|'ASSET'|'INSTITUTION'|'GLOBAL',
  --   scope_id: uuid|null,
  --   enabled: bool,
  --   rollout_pct: 0-100}]
  -- Rollout control
  rollout_pct     INT NOT NULL DEFAULT 0 CHECK (rollout_pct BETWEEN 0 AND 100),
  -- Status
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by      UUID REFERENCES users(id),
  created_by      UUID NOT NULL REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

SELECT create_updated_at_trigger('feature_flags');

-- ── System Mode Log ───────────────────────────────────────────
-- Append-only history of system mode transitions
CREATE TABLE system_mode_log (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  from_mode       system_mode,             -- null for initial entry
  to_mode         system_mode NOT NULL,
  reason          TEXT NOT NULL,
  triggered_by    TEXT NOT NULL
                  CHECK (triggered_by IN ('MANUAL','ALERT_AUTO','SCHEDULED','API')),
  actor_id        UUID REFERENCES users(id),
  incident_id     UUID REFERENCES incident_cases(id),
  -- Services notified
  propagated_to   TEXT[],                  -- list of services notified
  propagated_at   TIMESTAMPTZ,
  -- Duration (filled on next transition)
  ended_at        TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_system_mode_log_mode    ON system_mode_log(to_mode, created_at DESC);
CREATE INDEX idx_system_mode_log_created ON system_mode_log(created_at DESC);

-- Seed default config values
INSERT INTO config_entries (config_key, config_group, value, value_type, description, is_high_risk, created_by)
SELECT
  key, grp, val::JSONB, vtype, desc_, is_high, (SELECT id FROM users LIMIT 1)
FROM (VALUES
  ('quote.ttl_seconds',          'QUOTE',        '60',      'INTEGER', 'Quote time-to-live in seconds',              FALSE, FALSE),
  ('quote.max_ttl_seconds',      'QUOTE',        '300',     'INTEGER', 'Maximum configurable quote TTL',             FALSE, FALSE),
  ('eth.confirmations_required', 'CHAIN',        '12',      'INTEGER', 'Ethereum confirmation threshold',            FALSE, FALSE),
  ('btc.confirmations_required', 'CHAIN',        '3',       'INTEGER', 'Bitcoin confirmation threshold',             FALSE, FALSE),
  ('trx.confirmations_required', 'CHAIN',        '20',      'INTEGER', 'TRON confirmation threshold',                FALSE, FALSE),
  ('withdrawal.enabled',         'RISK',         'true',    'BOOLEAN', 'Global withdrawal switch',                   TRUE,  FALSE),
  ('trading.rfq_enabled',        'RISK',         'true',    'BOOLEAN', 'Global RFQ trading switch',                  TRUE,  FALSE),
  ('kyc.provider',               'KYC',          '"SUMSUB"','STRING',  'KYC/KYB provider',                           FALSE, FALSE),
  ('notification.email_enabled', 'NOTIFICATION', 'true',    'BOOLEAN', 'Email notification channel switch',          FALSE, FALSE),
  ('notification.sms_enabled',   'NOTIFICATION', 'false',   'BOOLEAN', 'SMS notification channel switch',            FALSE, FALSE),
  ('system.current_mode',        'SYSTEM',       '"NORMAL"','STRING',  'Current system operational mode',            TRUE,  FALSE)
) AS t(key, grp, val, vtype, desc_, is_high, dummy)
ON CONFLICT (config_key) DO NOTHING;
