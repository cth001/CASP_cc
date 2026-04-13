#!/bin/bash
# Creates per-service test databases and runs migrations.
# Executed once by PostgreSQL on first container startup.

set -e
PGUSER="$POSTGRES_USER"

echo "Creating CASP test databases..."

for DB in \
  casp_test_iam \
  casp_test_ledger \
  casp_test_risk_engine \
  casp_test_rfq \
  casp_test_auth \
  casp_test_oms \
  casp_test_lp_adapter \
  casp_test_deposit_address \
  casp_test_blockchain_monitor \
  casp_test_fund_ops \
  casp_test_config
do
  psql -v ON_ERROR_STOP=1 -U "$PGUSER" <<-EOSQL
    CREATE DATABASE "$DB";
    GRANT ALL PRIVILEGES ON DATABASE "$DB" TO "$PGUSER";
EOSQL
  echo "  ✓ Created $DB"
done

echo "Test databases ready."
