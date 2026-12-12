# Magic Setup: progress

Legend: ✅ working and verified · 🧪 verified by automated/mocked tests only ·
⏳ built, awaiting credentials/registration/deploy · ⬜ not started

## Stage 1: Foundation (PR #435, merged)

| Item | Status | Notes |
|---|---|---|
| Repository audit + architecture | ✅ | `ARCHITECTURE.md` §1 |
| Provider capability research | ✅ | `PROVIDER_CAPABILITIES.md` (docs only, no live calls) |
| Simplified stack (no Cloudflare; Vercel domains/DNS; Stripe optional) | ✅ | Plans, copy, schema, tools, docs |
| Schema + RLS (`20261206_magic_foundation.sql`) | 🧪 | Applied twice (idempotent) to local Postgres 16 with a Supabase auth stub; tenant-isolation test passes and fails when a leaky policy is injected. **Not applied to the production Supabase project.** |
| Data retention (pg_cron `magic-purge-expired`) | 🧪 | Scheduled only if pg_cron exists |
| Landing page `/magic` | ✅ | Rendered in production build; desktop + iPhone 13 screenshots; no console errors; no horizontal overflow |
| Magic sign-up / sign-in / sign-out | ⏳ | Built; sign-up **off** until `MAGIC_SIGNUP_ENABLED=true`. Needs the migration + a real Supabase to exercise end to end. Drafts (name/email only) verified to survive refresh. |
| Dashboard, websites, project tabs, connect, claude, settings, billing, help, admin | ⏳ | Built and type-checked; signed-in pages need the migration applied to render against real data. |
| Onboarding wizard (one question at a time, server-persisted, local drafts) | ⏳ | Logic unit-tested (`inferSetupPlan`, `nextUnansweredStep`); UI needs a real DB to click through. |
| DNS provider detection (read-only DoH) | ⏳ | Unit-tested classifiers; the live lookup runs in the deployed app |
| Encryption, redaction, PKCE helpers | 🧪 | Unit tests |
| Provider adapters | ⬜ | Interface + activation registry only; every provider reports `not_implemented` |
| MCP server | n/a | Delivered in Stage 2 (below) |

### Verification run (2026-12-06)

* `npx tsc --noEmit`: clean
* `npm run build`: success; all 24 `/magic` routes compiled
* `npm run test:magic`: 19/19 pass
* `npm run test:magic:db`: migration apply + replay, RLS isolation assertions pass
* Lint: the repo has no ESLint config/script, so none was run (unchanged convention)
* Existing routes: `/app/dashboard` still redirects to `/sign-in` when signed out

### To activate Stage 1 in an environment

1. Apply `supabase/migrations/20261206_magic_foundation.sql` (the normal migration flow).
2. Set Vercel env: `MAGIC_ENCRYPTION_KEY` (32 random bytes, base64), and when ready
   `MAGIC_SIGNUP_ENABLED=true` (requires `TURNSTILE_SECRET_KEY` or `CAPTCHA_PROVIDER=none`).
3. Make yourself a platform admin:
   `insert into public.magic_platform_admins (user_id) select id from auth.users where email = '<you>';`

## Stage 2: MCP server + OAuth (PR #436, merged)

| Item | Status | Notes |
|---|---|---|
| Schema (`20261207_magic_mcp_oauth.sql`): clients, grants, auth codes, tokens | 🧪 | Applies + replays on local Postgres; `mcp_oauth_rls.sql` proves clients/codes/tokens are invisible to `anon`/`authenticated`, a user sees only their own grants and can't write them, purge works, account deletion cascades. Assertions fail when a leaky policy or grant is injected. Applied to production by the migrations workflow on merge. |
| Retention (pg_cron `magic-mcp-purge-expired`, 03:41 UTC) | 🧪 | Scheduled only if pg_cron exists |
| OAuth discovery (RFC 9728 + RFC 8414, path-scoped issuer) | 🧪 | Served via rewrites; checked over HTTP against `next start` |
| Dynamic client registration (RFC 7591) | 🧪 | HTTP e2e (local REST stand-in → local Postgres) |
| Consent screen `/magic/oauth/authorize` | 🧪 | Browser e2e: Approve returns `code` + `state` + `iss` to Claude's callback; Cancel returns `access_denied`; an app that isn't Claude is labelled unverified and shows its return host; not framable; no mobile overflow |
| Token endpoint (PKCE S256, rotation, replay → family revoked), revocation | 🧪 | HTTP e2e |
| `/api/magic/mcp` (Streamable HTTP, JSON, stateless; 2025-11-25 / 06-18 / 03-26) | 🧪 | HTTP e2e: 401 challenge, initialize, tools/list (12 tools), tool calls, origin check, version header, 405 for GET |
| Stage 2 tools (onboarding, projects, context, plan, DNS detection) | 🧪 | HTTP e2e drives "Run Magic" from a blank account to a setup plan; cross-tenant ids are "not found"; a read-only grant can't write; calls are audited as Claude |
| Claude page: live status + Test connection | 🧪 | Browser e2e: all four checks green after connecting |
| Settings → Connected apps → Disconnect | 🧪 | Browser e2e: the token stops working immediately |
| Connecting from the real Claude app | ⏳ | Needs the migrations applied on a deployed environment. Then add the connector in Claude and say "Run Magic" |

"🧪" here means verified with real HTTP requests and a real browser against a
production build, backed by a local Postgres through a small test-only stand-in
for Supabase's REST API (the consent click used a stub session). It has **not**
been exercised against a real Supabase project or the real Claude app yet.

### Verification run (Stage 2)

* `npx tsc --noEmit`: clean · `npm run build`: success (6 new API routes + consent page)
* `npm run test:magic`: 40/40 · `npm run test:magic:db`: both SQL suites pass
* HTTP e2e: 12/12 · browser e2e: 17/17 checks · Guestlist `/app/dashboard` unchanged (redirects to `/sign-in`)

### To activate Stage 2 in an environment

1. Apply `20261206_magic_foundation.sql` then `20261207_magic_mcp_oauth.sql`.
2. Deploy. Open `/magic/claude` and press **Test connection**. The first three checks should be green.
3. In Claude: Settings → Connectors → Add custom connector → paste the URL shown → Connect → Approve.
4. Optional env: `MAGIC_PUBLIC_ORIGIN` pins the public origin (only needed behind an unusual proxy);
   `MAGIC_MCP_ALLOWED_ORIGINS` adds browser origins allowed to call the MCP endpoint.

## Stage 3: GitHub (PR #437, merged)

| Item | Status | Notes |
|---|---|---|
| Schema (`20261208_magic_github.sql`): installations table, refresh lease, OAuth state mode/context | 🧪 | Applies + replays; `github_rls.sql`: members read only their own installations, nobody but the server writes them; credentials/states invisible |
| Connect GitHub: user authorisation (PKCE S256, single-use state bound to user + account) → install | 🧪 | Unit-tested URL/exchange/refresh; callback never exchanges a `code` without a valid state it issued |
| Token storage + refresh (8 h access, single-use 6-month refresh) | 🧪 | Encrypted at rest (AES-GCM, AAD bound to account + kind + connection). Service e2e: 3 concurrent callers on an expired token → exactly 1 refresh (DB lease); `bad_refresh_token` → connection "expired", asks to reconnect |
| Installations sync (only Magic's own app) | 🧪 | Service e2e against a fake GitHub |
| Create private repo + starter push (one tree + one commit, `Magic-Setup-Project` trailer) | 🧪 | Service e2e: one repo, one commit of 20 files on GitHub's initial commit; retry is a no-op; crash between commit and ref update → retry adopts the repo, no duplicate; name conflict → clear error, no leftover row; other tenant → "not found" |
| Starter template (static and Supabase variants) | 🧪 | Both variants `npm install` + `next build` cleanly; customer text only in a JSON literal (`lib/site.ts`) |
| Link existing repo (needs push access + Magic installed on its owner) · Stop using in Magic (changes nothing on GitHub) | 🧪 | Detach verified to make no GitHub call |
| Webhook `/api/magic/webhooks/github` | 🧪 | HMAC checked first; redelivery deduped; installation deleted/suspend/unsuspend, repository deleted/renamed/archived, authorization revoked (tokens deleted), push (last commit) |
| Disconnect | 🧪 | Revokes the token at GitHub (best effort), deletes ciphertext and installations; repositories untouched |
| UI: Connections card (account, installs, Finish setup / Choose repositories / Disconnect), project Infrastructure → Code panel (create / link / detach, drafts auto-saved, cleared on submit) | 🧪 | Type-checked and built; not yet clicked through against real GitHub |
| MCP: `magic_check_connections`, `magic_get_repository`, `magic_create_repository` (live stage 3) | 🧪 | Catalogue ↔ implementation test |
| Against a real GitHub account | ⏳ | Needs the GitHub App created (steps on `/magic/admin` and in `lib/magic/providers/registry.ts`) and its env vars set |

"🧪" for Stage 3 means: unit tests plus a service-level run against local
Postgres (through the test-only REST stand-in) and an **in-process fake
GitHub**. No real GitHub account has been used yet, so nothing here is ✅.

### Verification run (Stage 3)

* `npx tsc --noEmit`: clean · `npm run build`: success
* `npm run test:magic`: 51/51 · `npm run test:magic:db`: 3 SQL suites pass
* Service e2e (not committed): 11/11 · starter builds: static ✓, Supabase ✓

### To activate Stage 3

1. Create the GitHub App exactly as listed on `/magic/admin` (GitHub card). Key points:
   callback `/api/magic/oauth/github/callback`; **Expire user authorization tokens** on;
   **Request user authorization (OAuth) during installation** on; webhook
   `/api/magic/webhooks/github` with a secret; permissions **Repository creation**
   (or Administration if not offered), **Contents** write, **Metadata** read, **Workflows** write.
2. Set `MAGIC_GITHUB_APP_SLUG`, `MAGIC_GITHUB_CLIENT_ID`, `MAGIC_GITHUB_CLIENT_SECRET`,
   `MAGIC_GITHUB_WEBHOOK_SECRET` and `MAGIC_ENCRYPTION_KEY` in Vercel (Production) and redeploy.
3. `/magic/connect` → Connect GitHub → install → open a project → Infrastructure → Create repository.

## Stage 4: Vercel (this PR)

| Item | Status | Notes |
|---|---|---|
| Schema (`20261209_magic_vercel.sql`): one installation ↔ one Magic account, deployment error/inspector columns, pg_cron purge | 🧪 | Applies + replays; `vercel_rls.sql`: a live installation can't be bound to a second account; members read only their own deployments and can't write them; purge removes only old Vercel ids |
| Connect Vercel (Integration install, personal or team) | 🧪 | State bound to user + account; installs started from Vercel's marketplace (no state) are never bound; the install-time token is read once for the account name and discarded |
| Short-lived tokens (1 h, `client_credentials`, Basic auth), cached encrypted | 🧪 | Service e2e: minted once then reused; a removed installation → connection "expired" |
| Create Vercel project linked to the GitHub repo + first production deployment | 🧪 | Service e2e against a fake Vercel: one project, one deployment, retry is a no-op, crash after create → adopted (no duplicate), missing Vercel GitHub app → clear error with the install link and no leftover row |
| Publish latest code (no stacking while one is in progress) | 🧪 | Service e2e |
| Deployment history (refresh on read + webhooks), live `*.vercel.app` address (workflow A), project status → Live | 🧪 | Service e2e |
| Build logs (ANSI stripped, secrets redacted, own deployments only) | 🧪 | Unit + service e2e |
| Environment variables: values to Vercel only, names recorded | 🧪 | Service e2e; secrets use Vercel's "sensitive" type; `NEXT_PUBLIC_*` can't be secret. Used by Stage 5 (Supabase keys) |
| Webhook `/api/magic/webhooks/vercel` | 🧪 | HMAC-SHA1 with the client secret; dedupe by event id; late "created" can't undo "ready"; untracked projects ignored; installation removed → tokens deleted |
| Disconnect | 🧪 | Deletes Magic's token only; doesn't uninstall the integration, so integration-owned settings and the website are untouched |
| UI: Vercel card on Connections (several accounts/teams), Hosting panel on Infrastructure (cost disclosure, Vercel GitHub app step), deployments page with build logs | 🧪 | Type-checked and built; not clicked through against real Vercel |
| MCP: `magic_get_infrastructure`, `magic_create_hosting`, `magic_get_deployment_status`, `magic_deploy`, `magic_get_build_logs` (live stage 4) | 🧪 | Catalogue ↔ implementation test |
| Rollback | ⬜ | Stage 8 (needs the approval flow) |
| Against a real Vercel account | ⏳ | Needs the Vercel Integration created and its env vars set |

"🧪" for Stage 4 means unit tests plus a service-level run against local
Postgres and an **in-process fake Vercel API**. No real Vercel account has
been used yet.

**To confirm on the first real install** (docs were silent or ambiguous):
the exact error Vercel returns when its GitHub app can't see the repo (Magic
matches any 400/403/404 mentioning git/repo); whether creating a Git-linked
project starts a deployment by itself (Magic checks, then starts one only if
none exists); and whether Vercel expects the user to be sent to its `next`
URL after an install started from our site (Magic currently returns them to
Magic).

### Verification run (Stage 4)

* `npx tsc --noEmit`: clean · `npm run build`: success
* `npm run test:magic`: 58/58 · `npm run test:magic:db`: 4 SQL suites pass
* Service e2e (not committed): Vercel 14/14, GitHub 11/11 (re-run)

### To activate Stage 4

1. Create the Vercel Integration exactly as listed on `/magic/admin` (Vercel card):
   redirect `/api/magic/oauth/vercel/callback`; webhook `/api/magic/webhooks/vercel`;
   scopes Projects, Deployments, Project Environment Variables (all), Domains (RW),
   Teams (R), User (R), Integration configuration (R).
2. Set `MAGIC_VERCEL_INTEGRATION_SLUG`, `MAGIC_VERCEL_CLIENT_ID`, `MAGIC_VERCEL_CLIENT_SECRET`
   in Vercel (Production) and redeploy.
3. `/magic/connect` → Connect Vercel → project → Infrastructure → Put it on Vercel.
   If asked, install Vercel's GitHub app on the repository owner and press it again.

## Next: Stage 5 (Supabase)
