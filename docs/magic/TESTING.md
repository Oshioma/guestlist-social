# Magic Setup: testing

| Layer | Command | What it covers | Kind |
|---|---|---|---|
| Unit | `npm run test:magic` | Requirements → plan inference (incl. "no Cloudflare", "unsure never provisions"), onboarding resume, schema validation, domain normalisation/apex/workflow A-B-C classification, DNS-provider identification, nameserver-migration record diff, redaction, AES-GCM AAD binding + tamper detection, PKCE | Pure, no network |
| Database | `MAGIC_TEST_DB_URL=… npm run test:magic:db` | Migration applies and replays (idempotent); RLS tenant isolation: cross-account read/insert/update, member role can't write, credentials invisible, anon sees nothing | Local throwaway Postgres + Supabase auth stub (`tests/magic/supabase_stub.sql`). **Never point at production.** |
| Unit (Stage 2) | `npm run test:magic` | OAuth rules (metadata paths, scopes, PKCE S256, redirect/resource matching, DCR validation, spoof-proof client names, token formats + redaction), JSON-RPC core (version negotiation, notifications, errors, scope denial, arg validation, timeouts, no internal leakage), catalogue ↔ tool consistency | Pure |
| Database (Stage 2) | `tests/magic/mcp_oauth_rls.sql` (run by `test:magic:db`) | MCP clients/codes/tokens invisible to browsers, grants own-only and read-only, purge, cascade on account delete | Local throwaway Postgres |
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
