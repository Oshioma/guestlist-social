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
