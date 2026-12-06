#!/usr/bin/env bash
#
# Magic Setup — database tests against a THROWAWAY local Postgres.
#
# Applies the Magic migrations (twice, to prove they're idempotent) on top of a
# minimal stub of Supabase's auth schema and roles, then runs the tenant-
# isolation assertions. Never point this at a real Supabase project.
#
# Usage: MAGIC_TEST_DB_URL=postgres://postgres@localhost:5432/magic_test scripts/magic-test-db.sh
#   The database must be empty (it is dropped and re-created by name).
set -euo pipefail

: "${MAGIC_TEST_DB_URL:?MAGIC_TEST_DB_URL is required (an empty scratch database)}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PSQL=(psql "$MAGIC_TEST_DB_URL" -v ON_ERROR_STOP=1 -q)

"${PSQL[@]}" -c "drop schema if exists public cascade; drop schema if exists auth cascade; create schema public;" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/tests/magic/supabase_stub.sql"

for f in "$ROOT"/supabase/migrations/*magic*.sql; do
  echo "apply  $(basename "$f")"
  "${PSQL[@]}" -f "$f" 2>&1 | { grep -v NOTICE || true; }
  echo "replay $(basename "$f")"
  "${PSQL[@]}" -f "$f" 2>&1 | { grep -v NOTICE || true; }
done

for t in "$ROOT"/tests/magic/*.sql; do
  case "$(basename "$t")" in supabase_stub.sql) continue ;; esac
  echo "test   $(basename "$t")"
  "${PSQL[@]}" -f "$t"
done
