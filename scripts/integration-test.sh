#!/usr/bin/env bash
# ============================================================
# CASP Phase 1 — Integration Test Runner
# ============================================================
# Usage:
#   ./scripts/integration-test.sh           # run all suites
#   ./scripts/integration-test.sh --keep    # keep infra running after tests
#   ./scripts/integration-test.sh --no-up   # skip docker up (infra already running)
#
# Prerequisites:
#   • Docker + Docker Compose v2
#   • pnpm installed (workspace root)
#   • PostgreSQL test databases created by docker/init-test-db.sh
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

KEEP_INFRA=false
SKIP_UP=false

for arg in "$@"; do
  case $arg in
    --keep)   KEEP_INFRA=true  ;;
    --no-up)  SKIP_UP=true     ;;
  esac
done

COMPOSE_FILE="${ROOT}/docker/docker-compose.test.yml"

# ── Colours ──────────────────────────────────────────────────
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

log()  { echo -e "${GREEN}[integration]${NC} $*"; }
warn() { echo -e "${YELLOW}[integration]${NC} $*"; }
err()  { echo -e "${RED}[integration]${NC} $*" >&2; }

# ── Cleanup trap ─────────────────────────────────────────────
cleanup() {
  local exit_code=$?
  if [[ "${KEEP_INFRA}" == "true" ]]; then
    warn "Keeping test infrastructure running (--keep flag set)"
  else
    log "Tearing down test infrastructure…"
    docker compose -f "${COMPOSE_FILE}" down -v --remove-orphans 2>/dev/null || true
  fi
  exit ${exit_code}
}
trap cleanup EXIT

# ── 1. Start infrastructure ──────────────────────────────────
if [[ "${SKIP_UP}" == "false" ]]; then
  log "Starting test infrastructure (PostgreSQL / Kafka / Redis)…"
  docker compose -f "${COMPOSE_FILE}" up -d --wait

  # ── 2. Wait for PostgreSQL to be ready ──────────────────────
  log "Waiting for PostgreSQL to accept connections…"
  for i in $(seq 1 30); do
    if docker compose -f "${COMPOSE_FILE}" exec -T postgres-test \
        pg_isready -U casp_test -d casp_test 2>/dev/null; then
      break
    fi
    if [[ $i -eq 30 ]]; then
      err "PostgreSQL did not become ready within 60s"
      exit 1
    fi
    sleep 2
  done
  log "PostgreSQL is ready."

  # ── 3. Initialise test databases ────────────────────────────
  log "Initialising per-service test databases…"
  docker compose -f "${COMPOSE_FILE}" exec -T postgres-test \
    bash /docker-entrypoint-initdb.d/init-test-db.sh 2>/dev/null \
    || bash "${ROOT}/docker/init-test-db.sh" \
    || warn "init-test-db.sh not found or already initialised — continuing"

  # ── 4. Wait for Kafka ────────────────────────────────────────
  log "Waiting for Kafka broker…"
  for i in $(seq 1 20); do
    if docker compose -f "${COMPOSE_FILE}" exec -T kafka-test \
        kafka-broker-api-versions.sh --bootstrap-server localhost:9092 \
        > /dev/null 2>&1; then
      break
    fi
    if [[ $i -eq 20 ]]; then
      warn "Kafka not yet ready after 40s — Kafka-dependent tests may fail"
      break
    fi
    sleep 2
  done
else
  log "Skipping docker up (--no-up flag set)"
fi

# ── 5. Install dependencies ───────────────────────────────────
log "Installing workspace dependencies…"
cd "${ROOT}"
pnpm install --frozen-lockfile 2>/dev/null || pnpm install

# ── 6. Run integration tests ──────────────────────────────────
log "Running Phase 1 integration tests…"
echo ""
echo "══════════════════════════════════════════════════════"
echo "  CASP Integration Test Suite — Phase 1"
echo "══════════════════════════════════════════════════════"
echo ""

EXIT_CODE=0
pnpm test:integration 2>&1 || EXIT_CODE=$?

echo ""
echo "══════════════════════════════════════════════════════"
if [[ $EXIT_CODE -eq 0 ]]; then
  log "✅  All integration tests PASSED"
else
  err "❌  Integration tests FAILED (exit code: ${EXIT_CODE})"
fi
echo "══════════════════════════════════════════════════════"

exit ${EXIT_CODE}
