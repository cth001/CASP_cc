-- ============================================================
-- CASP Database Schema - Master Migration Script
-- Run this file to create the complete schema from scratch.
-- Order matters: dependencies must be created first.
-- ============================================================

\echo '=== CASP Database Migration ==='
\echo 'Step 1/11: Extensions & Types'
\i 00_extensions_and_types.sql

-- Note: institutions table is referenced by users, so create it first.
-- 01_iam.sql creates both tables (institutions before users).
\echo 'Step 2/11: IAM (Users, Roles, Sessions, Institutions)'
\i 01_iam.sql

\echo 'Step 3/11: KYC / Suitability'
\i 02_kyc.sql

\echo 'Step 4/11: Assets & Address Manager'
\i 03_address_manager.sql

\echo 'Step 5/11: Onchain Monitor'
\i 04_onchain_monitor.sql

\echo 'Step 6/11: Transfer Service'
\i 05_transfer_service.sql

\echo 'Step 7/11: Balance & Ledger (CRITICAL)'
\i 06_ledger.sql

\echo 'Step 8/11: Risk & Limit Engine'
\i 07_risk_engine.sql

\echo 'Step 9/11: RFQ & Quote Service'
\i 08_rfq_quote.sql

\echo 'Step 10/11: Authorization, OMS & Execution'
\i 09_authorization_oms_execution.sql

\echo 'Step 11/11: Reconciliation, Audit, Notification, Monitoring & Config'
\i 10_reconciliation_audit_notification.sql
\i 11_monitoring_config.sql

\echo '=== Migration Complete ==='
