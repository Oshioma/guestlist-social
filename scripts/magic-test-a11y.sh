#!/usr/bin/env bash
# Accessibility + phone-size check of every Magic page (Stage 10).
#
# Builds the app against the fake Supabase (tests/magic/e2e/fake-postgrest.mjs
# on a throwaway Postgres), seeds a signed-in workspace with a website, starts
# `next start`, and runs tests/magic/a11y/a11y.mjs (axe-core + layout checks +
# screenshots in test-results/magic-a11y).
#
#   MAGIC_TEST_DB_URL=postgresql://...localhost.../magic_test npm run test:magic:a11y
#   A11Y_SKIP_BUILD=1 to reuse an existing fake-env build.
set -euo pipefail

: "${MAGIC_TEST_DB_URL:?Set MAGIC_TEST_DB_URL to a throwaway local Postgres}"
case "$MAGIC_TEST_DB_URL" in
  *localhost*|*127.0.0.1*|*host=/*) ;;
  *) echo "Refusing: MAGIC_TEST_DB_URL must point at a local throwaway database." >&2; exit 2 ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
FAKE_PORT="${FAKE_PORT:-54321}"
APP_PORT="${APP_PORT:-3100}"
DB="$MAGIC_TEST_DB_URL"

export NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:${FAKE_PORT}"
export NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY="fake-anon"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="fake-anon"
export SUPABASE_SERVICE_ROLE_KEY="fake-service-role"
export MAGIC_ENCRYPTION_KEY="${MAGIC_ENCRYPTION_KEY:-$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))')}"
export MAGIC_RESEND_DISABLED=1
export NEXT_TELEMETRY_DISABLED=1

pids=()
cleanup() { for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

bash scripts/magic-test-db.sh >/dev/null

FAKE_PORT="$FAKE_PORT" node tests/magic/e2e/fake-postgrest.mjs >/dev/null 2>&1 &
pids+=($!)

sql() { psql "$DB" -X -q -tA -v ON_ERROR_STOP=1 -c "$1"; }
U="00000000-0000-0000-0000-00000000e2a1"
sql "insert into auth.users (id, email) values ('$U', 'a@e2e.test') on conflict do nothing"
ACCT="$(sql "select public.magic_ensure_account('$U', 'Ada''s workspace')")"
sql "insert into public.magic_platform_admins (user_id) values ('$U') on conflict do nothing"
PLAN='{"version":1,"template":"saas","templateLabel":"SaaS starter","features":{"auth":true,"database":true,"email":false,"payments":false},"services":[{"provider":"github","necessity":"required","reason":"Stores the code"},{"provider":"vercel","necessity":"required","reason":"Hosts the website"},{"provider":"supabase","necessity":"required","reason":"Sign-ups and data"}],"domainWorkflow":"vercel_url","domain":null,"summary":["A website with sign-ups"],"costNotes":[]}'
PROJECT="$(sql "insert into public.magic_projects (account_id, name, slug, status, live_url, setup_plan, requirements) values ('$ACCT', 'Bakery Bookings', 'bakery-bookings', 'active', 'https://bakery-bookings.vercel.app', '$PLAN', '{\"name\":\"Bakery Bookings\",\"siteType\":\"saas\"}') returning id")"
APPROVAL="$(sql "insert into public.magic_approvals (account_id, project_id, action, risk, summary, plan) values ('$ACCT', '$PROJECT', 'vercel.set_production', 'high', 'Put the 12 May version of Bakery Bookings back live', '{\"fingerprint\":\"f\",\"steps\":[\"Point bakery-bookings.vercel.app at the earlier version\"]}') returning id")"
sql "insert into public.magic_operation_logs (account_id, project_id, actor_type, action, summary) values ('$ACCT', '$PROJECT', 'user', 'project.created', 'Created Bakery Bookings')" || true

if [ -z "${A11Y_SKIP_BUILD:-}" ]; then
  echo "building with the fake Supabase env…"
  node node_modules/next/dist/bin/next build >${TMPDIR:-/tmp}/magic-a11y-build.log 2>&1 || { tail -40 ${TMPDIR:-/tmp}/magic-a11y-build.log; exit 1; }
fi

if curl -fsS -o /dev/null "http://127.0.0.1:${APP_PORT}/magic" 2>/dev/null; then
  echo "port ${APP_PORT} is already in use" >&2
  exit 1
fi
node node_modules/next/dist/bin/next start -p "$APP_PORT" >${TMPDIR:-/tmp}/magic-a11y-server.log 2>&1 &
pids+=($!)
for _ in $(seq 1 60); do curl -fsS -o /dev/null "http://127.0.0.1:${APP_PORT}/magic" && break; sleep 1; done

A11Y_BASE="http://127.0.0.1:${APP_PORT}" \
A11Y_IDS="{\"project\":\"$PROJECT\",\"approval\":\"$APPROVAL\",\"account\":\"$ACCT\"}" \
  node tests/magic/a11y/a11y.mjs
