-- ============================================================
-- CASP Database Schema
-- File: 01_iam.sql
-- Module: M5 - Identity & Access Management
-- ============================================================

-- ── Users ───────────────────────────────────────────────────
CREATE TABLE users (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email             TEXT NOT NULL UNIQUE,
  phone             TEXT,                              -- E.164 format
  password_hash     TEXT NOT NULL,                     -- bcrypt
  status            TEXT NOT NULL DEFAULT 'PENDING'    -- PENDING/ACTIVE/SUSPENDED/CLOSED
                    CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','CLOSED')),
  user_type         TEXT NOT NULL DEFAULT 'INDIVIDUAL'
                    CHECK (user_type IN ('INDIVIDUAL','INSTITUTION')),
  institution_id    UUID REFERENCES institutions(id),  -- null for individual
  mfa_enabled       BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_enforced      BOOLEAN NOT NULL DEFAULT FALSE,    -- true for internal staff
  can_trade         BOOLEAN NOT NULL DEFAULT FALSE,    -- fine-grained permission flags
  can_withdraw      BOOLEAN NOT NULL DEFAULT FALSE,
  can_onramp        BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at     TIMESTAMPTZ,
  last_login_ip     INET,
  failed_login_count INT NOT NULL DEFAULT 0,
  locked_until      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at        TIMESTAMPTZ                       -- soft delete
);

CREATE INDEX idx_users_email        ON users(email) WHERE deleted_at IS NULL;
CREATE INDEX idx_users_institution  ON users(institution_id) WHERE institution_id IS NOT NULL;
CREATE INDEX idx_users_status       ON users(status);
SELECT create_updated_at_trigger('users');

-- ── Institutions ────────────────────────────────────────────
CREATE TABLE institutions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  legal_name      TEXT NOT NULL,
  registration_no TEXT NOT NULL,
  country_code    CHAR(2) NOT NULL,                  -- ISO 3166-1 alpha-2
  status          TEXT NOT NULL DEFAULT 'PENDING'
                  CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','CLOSED')),
  kyb_status      kyc_status NOT NULL DEFAULT 'NOT_STARTED',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

SELECT create_updated_at_trigger('institutions');

-- ── Institution Members ──────────────────────────────────────
-- Maps users to institution roles (triangle model)
CREATE TABLE institution_members (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id  UUID NOT NULL REFERENCES institutions(id),
  user_id         UUID NOT NULL REFERENCES users(id),
  role            TEXT NOT NULL
                  CHECK (role IN ('INSTITUTION_ADMIN','INSTITUTION_OPERATOR','INSTITUTION_APPROVER')),
  status          TEXT NOT NULL DEFAULT 'ACTIVE'
                  CHECK (status IN ('ACTIVE','SUSPENDED','REMOVED')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (institution_id, user_id)
);

CREATE INDEX idx_inst_members_institution ON institution_members(institution_id);
CREATE INDEX idx_inst_members_user        ON institution_members(user_id);
SELECT create_updated_at_trigger('institution_members');

-- ── Roles ───────────────────────────────────────────────────
CREATE TABLE roles (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL UNIQUE,   -- CUSTOMER, TRADER, OPS, RISK_COMPLIANCE, FINANCE,
                                      -- IT_SECURITY, MANAGEMENT, AUDITOR,
                                      -- INSTITUTION_ADMIN, INSTITUTION_OPERATOR, INSTITUTION_APPROVER
  description TEXT,
  is_internal BOOLEAN NOT NULL DEFAULT FALSE,  -- true = internal staff role
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed built-in roles
INSERT INTO roles (name, description, is_internal) VALUES
  ('CUSTOMER',               'Individual or institutional client',        FALSE),
  ('TRADER',                 'Trading desk - handles RFQ pricing',        TRUE),
  ('SENIOR_TRADER',          'Senior trader with override capabilities',  TRUE),
  ('DEALING_SUPERVISOR',     'Supervises trading desk operations',        TRUE),
  ('AGENT_OPERATOR',         'Operates AI agent workflows',              TRUE),
  ('AI_AGENT_SUPERVISOR',    'Monitors and overrides AI agents',          TRUE),
  ('OPS',                    'Operations team - customer/fund management',TRUE),
  ('RISK_COMPLIANCE',        'Risk and compliance team',                  TRUE),
  ('FINANCE',                'Finance team - reconciliation, reporting',  TRUE),
  ('IT_SECURITY',            'IT security - access logs, SIEM',           TRUE),
  ('MANAGEMENT',             'Management dashboards, read-only',          TRUE),
  ('AUDITOR',                'External/internal auditor, read-only',      TRUE),
  ('SYSTEM_ADMIN',           'System configuration, feature flags',       TRUE),
  ('INSTITUTION_ADMIN',      'Institution account management',            FALSE),
  ('INSTITUTION_OPERATOR',   'Institution trading operations',            FALSE),
  ('INSTITUTION_APPROVER',   'Institution withdrawal approvals',          FALSE);

-- ── User Roles ───────────────────────────────────────────────
CREATE TABLE user_roles (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id),
  role_id    UUID NOT NULL REFERENCES roles(id),
  granted_by UUID REFERENCES users(id),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  UNIQUE (user_id, role_id)
);

CREATE INDEX idx_user_roles_user ON user_roles(user_id) WHERE revoked_at IS NULL;

-- ── Permissions ──────────────────────────────────────────────
-- Fine-grained permission definitions
CREATE TABLE permissions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code        TEXT NOT NULL UNIQUE,   -- e.g. 'orders:read', 'withdrawals:approve'
  module      TEXT NOT NULL,          -- e.g. 'OMS', 'LEDGER'
  action      TEXT NOT NULL,          -- e.g. 'read', 'write', 'approve', 'export'
  description TEXT
);

CREATE TABLE role_permissions (
  role_id       UUID NOT NULL REFERENCES roles(id),
  permission_id UUID NOT NULL REFERENCES permissions(id),
  PRIMARY KEY (role_id, permission_id)
);

-- ── MFA Configurations ───────────────────────────────────────
CREATE TABLE mfa_configs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) UNIQUE,
  method      TEXT NOT NULL CHECK (method IN ('TOTP','SMS')),
  totp_secret TEXT,                        -- encrypted, null if SMS
  phone       TEXT,                        -- null if TOTP
  backup_codes TEXT[],                     -- hashed backup codes
  verified_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

SELECT create_updated_at_trigger('mfa_configs');

-- ── Sessions ────────────────────────────────────────────────
CREATE TABLE sessions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id),
  token_hash    TEXT NOT NULL UNIQUE,       -- SHA-256 of JWT jti
  device_info   JSONB,                      -- user agent, device type
  ip_address    INET NOT NULL,
  mfa_verified  BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at    TIMESTAMPTZ
);

CREATE INDEX idx_sessions_user       ON sessions(user_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_sessions_token_hash ON sessions(token_hash);
CREATE INDEX idx_sessions_expires    ON sessions(expires_at);

-- ── IP Allowlists (for internal staff) ───────────────────────
CREATE TABLE ip_allowlists (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID REFERENCES users(id),    -- null = applies to all internal users
  role_id     UUID REFERENCES roles(id),    -- null = applies to specific user only
  cidr        CIDR NOT NULL,
  description TEXT,
  created_by  UUID NOT NULL REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at  TIMESTAMPTZ
);

CREATE INDEX idx_ip_allowlists_user ON ip_allowlists(user_id) WHERE revoked_at IS NULL;

-- ── API Keys (for internal service-to-service auth) ──────────
CREATE TABLE api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_name TEXT NOT NULL,               -- e.g. 'omsService', 'riskEngine'
  key_hash     TEXT NOT NULL UNIQUE,        -- SHA-256 of the actual key
  key_prefix   CHAR(8) NOT NULL,            -- first 8 chars for identification
  scopes       TEXT[] NOT NULL DEFAULT '{}',
  expires_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_by   UUID REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at   TIMESTAMPTZ
);

-- ── Device Bindings (for mobile app) ─────────────────────────
CREATE TABLE device_bindings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id),
  device_id       TEXT NOT NULL,              -- hardware/OS generated ID
  platform        TEXT NOT NULL CHECK (platform IN ('IOS','ANDROID')),
  push_token      TEXT,                       -- FCM/APNs token
  device_name     TEXT,
  is_trusted      BOOLEAN NOT NULL DEFAULT FALSE,
  bound_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_active_at  TIMESTAMPTZ,
  revoked_at      TIMESTAMPTZ,
  UNIQUE (user_id, device_id)
);

CREATE INDEX idx_device_bindings_user ON device_bindings(user_id) WHERE revoked_at IS NULL;
