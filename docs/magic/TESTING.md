# Magic Setup: testing

| Layer | Command | What it covers | Kind |
|---|---|---|---|
| Unit | `npm run test:magic` | Requirements → plan inference (incl. "no Cloudflare", "unsure never provisions"), onboarding resume, schema validation, domain normalisation/apex/workflow A-B-C classification, DNS-provider identification, nameserver-migration record diff, redaction, AES-GCM AAD binding + tamper detection, PKCE | Pure, no network |
| Database | `MAGIC_TEST_DB_URL=… npm run test:magic:db` | Migration applies and replays (idempotent); RLS tenant isolation: cross-account read/insert/update, member role can't write, credentials invisible, anon sees nothing | Local throwaway Postgres + Supabase auth stub (`tests/magic/supabase_stub.sql`). **Never point at production.** |
| Unit (Stage 2) | `npm run test:magic` | OAuth rules (metadata paths, scopes, PKCE S256, redirect/resource matching, DCR validation, spoof-proof client names, token formats + redaction), JSON-RPC core (version negotiation, notifications, errors, scope denial, arg validation, timeouts, no internal leakage), catalogue ↔ tool consistency | Pure |
| Database (Stage 2) | `tests/magic/mcp_oauth_rls.sql` (run by `test:magic:db`) | MCP clients/codes/tokens invisible to browsers, grants own-only and read-only, purge, cascade on account delete | Local throwaway Postgres |
| Unit (Stage 3) | `npm run test:magic` | GitHub webhook HMAC, error classification (401/403/404/409/422/429/5xx, primary + secondary rate limits), request wrapper (fixed host, no blind write retries, token redaction), PKCE/authorise/install URLs, token response parsing + refresh, safe return paths, starter rendering (variants, escaping, valid repo names) | Pure, mocked fetch |
| Database (Stage 3) | `tests/magic/github_rls.sql` | Installations member-read only, no browser writes, uniqueness, provider check; credentials/states invisible | Local throwaway Postgres |
| Service e2e (Stage 3) | Manual script (not committed) | `lib/magic/server/github.ts` + webhook route against local Postgres and an in-process fake GitHub: encryption at rest, install sync, repo + single starter commit, idempotent retry, crash recovery, conflicts, tenant isolation, single-flight refresh, webhooks, detach, disconnect | **Mocked GitHub.** Not integration-verified |
| Starter build (Stage 3) | Manual | Render both starter variants, `npm install` + `next build` | Real npm + Next |
| Unit (Stage 4) | `npm run test:magic` | Vercel webhook HMAC-SHA1, error classification (incl. disabled configuration, 402, 429 + Retry-After), request wrapper (fixed host, teamId, no blind write retries), install URL/exchange, short-lived token minting (Basic only), deployment state mapping, live-alias choice, project names, build-log redaction | Pure, mocked fetch |
| Database (Stage 4) | `tests/magic/vercel_rls.sql` | One installation ↔ one account, deployments member-read only, purge scope | Local throwaway Postgres |
| Service e2e (Stage 4) | Manual script (not committed) | `lib/magic/server/vercel.ts` + webhook route against local Postgres and an in-process fake Vercel API (14 checks) | **Mocked Vercel.** Not integration-verified |
| Unit (Stage 5) | `npm run test:magic` | Supabase authorize URL (no deprecated scope), token parsing (bad `expires_in` fallback, `project_refs`), Basic client auth + one body-credential retry on `invalid_client`, no retry on `invalid_grant`, error classification (free-plan wording, 429 reset), request wrapper (fixed host, `/v1` only, no write retries, redaction), status mapping, publishable-key choice (never secret/service_role), cost notes, SQL review, starter migration passes its own review, schema parsing + RLS assessment, approval fingerprints, Stage 5 tool catalogue | Pure, mocked fetch |
| Database (Stage 5) | `tests/magic/supabase_db_rls.sql` | One live database per website, one pending create request, approvals member-read only (no browser insert/approve), db passwords invisible | Local throwaway Postgres |
| Service e2e (Stage 5) | Manual script (not committed) | `lib/magic/server/{supabase,approvals,approval-run}.ts` against local Postgres and in-process fake Supabase + Vercel APIs (13 checks): encryption at rest, single-flight renewal, free-limit block, approval-only request, Claude can't approve, fingerprint/expiry/rejection, quota leaves nothing, create once + adopt after crash, finish steps (publishable key only), security findings resolve, migration applied exactly, tenant isolation, disconnect | **Mocked Supabase.** Not integration-verified |
| Unit (Stage 6) | `npm run test:magic` | Failure classification, recheck/maximum waits, workflow status mapping, partially-complete rule, backoff cap, plan → steps, live-site URL allow-list, Stage 6 tool catalogue | Pure |
| Database (Stage 6) | `tests/magic/workflow_rls.sql` | One live setup per website, one live job per workflow, claim (due only, no double-claim, stale-lock recovery, workflow scope, service role only), members can't read jobs or write workflows/steps | Local throwaway Postgres |
| Service e2e (Stage 6) | Manual script (not committed) | `lib/magic/workflow/engine.ts` with injected step runners (10 checks): happy path in order, reuse of live setup, tenant isolation, retry + backoff, needs-person stop + Resume, waiting + nudge, overlong wait, cancel (queued and mid-step), three concurrent workers, role downgrade, crash re-queue | Local Postgres. Real runners are covered by the Stage 3–5 service e2e, not yet chained end-to-end against real accounts |
| Unit (Stage 7a) | `npm run test:magic` | Relative host names, records from Vercel's config (rank order, ignores bad values), ownership TXT, domain state, price parsing, registration-detail validation (E.164, ISO country), extra-TLD-field detection, buy error copy ("nothing was bought"), registrar error shape, order states, DNS wait pacing, domain step in the plan, Stage 7a tool catalogue | Pure |
| Database (Stage 7a) | `tests/magic/domains_rls.sql` | One order per approval, one live order per domain, one pending purchase request per website, redirect-code/last-error checks, members read own domains/orders only and can't write | Local throwaway Postgres |
| Service e2e (Stage 7a) | Manual script (not committed) | `lib/magic/server/domains.ts` + approval run + `configure_domain` step against local Postgres and fake Vercel API, DoH and website (8 checks): connect apex+www (308), records from Vercel, nothing written at external DNS, step waits then completes and moves the live URL, another project's domain refused, Vercel-DNS add vs never-replace, remove, tenant isolation, buy → approval → Claude can't approve → bought once → contact scrubbed → auto-connect, price change, unclear answer → unknown → no repeat → reconciled | **Mocked Vercel.** Not integration-verified |
| Types / build | `npx tsc --noEmit`, `npm run build` | Whole app incl. Guestlist | |
| UI smoke | Playwright against `next start` | Landing (desktop + iPhone 13), sign-up draft restore (password never restored), redirects for signed-out users, no console errors, no horizontal overflow | Manual script |
| Connector e2e (Stage 2) | Manual scripts (not committed) against `next start` | Full DCR → consent click → token → MCP "Run Magic" → refresh rotation/replay → revoke → disconnect; tenant isolation; Claude page test button; Settings disconnect | Local Postgres behind a minimal test-only REST stand-in for PostgREST, with a stub session. Not a substitute for the real-Claude check in PROGRESS.md |

Running the DB tests locally (Postgres 16):

```bash
initdb -D /var/tmp/magicpg && pg_ctl -D /var/tmp/magicpg -o "-p 5499 -k /var/tmp" start
createdb -h /var/tmp -p 5499 magic_test
MAGIC_TEST_DB_URL="postgresql://postgres@/magic_test?host=/var/tmp&port=5499" npm run test:magic:db
```

## Honesty rules
* Mocked or stubbed provider tests are labelled as such and never count as
  "integration verified".
* An integration is marked ✅ in PROGRESS.md only after a real authorised
  account has been exercised (create → verify → idempotent retry → revoke).
* Each provider stage adds: contract tests against recorded fixtures,
  failure-injection tests (429, 5xx, timeout mid-create → reconcile without a
  duplicate), and a manual run against a sandbox account.
