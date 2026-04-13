#!/bin/bash
# Create shadow database for Prisma migrations
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" <<-EOSQL
  CREATE DATABASE casp_shadow;
  GRANT ALL PRIVILEGES ON DATABASE casp_shadow TO $POSTGRES_USER;
EOSQL
