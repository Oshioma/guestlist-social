#!/usr/bin/env bash
#
# Video editor — database tests against a THROWAWAY local Postgres.
# Applies the video migration twice (idempotency) on a Supabase stub, then runs
# the RLS / job-queue assertions. Never point this at a real Supabase project.
#
# Usage: VIDEO_TEST_DB_URL=postgres://postgres@localhost:5432/video_test scripts/video-test-db.sh
set -euo pipefail
: "${VIDEO_TEST_DB_URL:?VIDEO_TEST_DB_URL is required (an empty scratch database)}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PSQL=(psql "$VIDEO_TEST_DB_URL" -v ON_ERROR_STOP=1 -q)

"${PSQL[@]}" -c "drop schema if exists public cascade; drop schema if exists auth cascade; drop schema if exists storage cascade; drop schema if exists cron cascade; drop schema if exists net cascade; create schema public;" >/dev/null 2>&1
"${PSQL[@]}" -f "$ROOT/tests/video/supabase_stub.sql"

# pg_cron / pg_net aren't available locally; the stub provides their functions.
for pass in apply replay; do
  for MIG in "$ROOT"/supabase/migrations/*_video_*.sql; do
    echo "$pass $(basename "$MIG")"
    grep -v '^create extension' "$MIG" | "${PSQL[@]}" 2>&1 | { grep -v NOTICE || true; }
  done
done

for t in "$ROOT"/tests/video/*.sql; do
  case "$(basename "$t")" in supabase_stub.sql) continue ;; esac
  echo "test   $(basename "$t")"
  "${PSQL[@]}" -f "$t"
done
