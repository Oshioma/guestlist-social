#!/usr/bin/env bash
#
# Magic Setup — service end-to-end tests against a THROWAWAY local Postgres.
#
# For each suite: reset the database (scripts/magic-test-db.sh applies the
# migrations and runs the SQL tests), then run the suite. Supabase's REST API
# is played by tests/magic/e2e/fake-postgrest.mjs (psql underneath); every
# provider (GitHub, Vercel, Supabase Management, Resend, Stripe, DNS) is an
# in-process fake inside each suite. Nothing leaves the machine.
#
# Usage: MAGIC_TEST_DB_URL=postgresql://postgres@localhost:5432/magic_test scripts/magic-test-e2e.sh [suite ...]
#   e.g. scripts/magic-test-e2e.sh stage9 health
set -euo pipefail

: "${MAGIC_TEST_DB_URL:?MAGIC_TEST_DB_URL is required (an empty scratch database)}"
case "$MAGIC_TEST_DB_URL" in
  *localhost*|*127.0.0.1*|*host=/*) ;;
  *) echo "Refusing to run: MAGIC_TEST_DB_URL must be a local throwaway database." >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export FAKE_PORT="${FAKE_PORT:-54321}"

node "$ROOT/tests/magic/e2e/fake-postgrest.mjs" > "${TMPDIR:-/tmp}/magic-fake-postgrest.log" 2>&1 &
FAKE_PID=$!
trap 'kill "$FAKE_PID" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do
  curl -s -o /dev/null "http://127.0.0.1:${FAKE_PORT}/rest/v1/" && break
  sleep 0.2
done

if [ "$#" -gt 0 ]; then
  SUITES=("$@")
else
  SUITES=()
  for f in "$ROOT"/tests/magic/e2e/*.e2e.test.mts; do SUITES+=("$(basename "$f" .e2e.test.mts)"); done
fi

FAILED=()
for s in "${SUITES[@]}"; do
  bash "$ROOT/scripts/magic-test-db.sh" > /dev/null
  echo "e2e    $s"
  if ! (cd "$ROOT" && node --conditions=react-server --import tsx --test --test-reporter=dot "tests/magic/e2e/$s.e2e.test.mts"); then
    FAILED+=("$s")
  fi
done

if [ "${#FAILED[@]}" -gt 0 ]; then
  echo "FAILED: ${FAILED[*]}" >&2
  exit 1
fi
echo "all e2e suites passed (${#SUITES[@]})"
