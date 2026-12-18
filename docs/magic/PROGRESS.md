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

## Stage 4: Vercel (PR #447, merged)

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

## Stage 5: Supabase + approvals (PR #448, merged)

| Item | Status | Notes |
|---|---|---|
| Schema (`20261210_magic_supabase.sql`): one live database per website, one pending "create database" request per website, approval outcome columns, setup lease | 🧪 | Applies + replays; `supabase_db_rls.sql`: race guards hold; members read only their own approvals and can't create or approve them; database passwords invisible to browsers |
| Connect Supabase (OAuth + PKCE S256, one organization per grant) | 🧪 | State bound to user + account; code only exchanged with a valid state + verifier; two workspaces may each hold their own grant to the same organization |
| Token renewal under a DB lease; new refresh token always stored | 🧪 | Service e2e: two concurrent requests → one renewal; works with or without rotation |
| **Approvals** (`/magic/approvals/[id]`) | 🧪 | Claude and the web app can only *ask*. A person with edit rights approves on the page; the request is consumed atomically, once, unexpired, and only if its fingerprint matches what the page showed. Claude connections can never approve |
| Plan a database: organization plan + free-project check + cost notes | 🧪 | Free org with two active projects → blocked with a plain explanation (paused projects don't count); paid org → "adds a monthly charge" |
| Create database (approved only): password generated + stored encrypted **before** the API call; crash-safe adopt | 🧪 | Service e2e against a fake Supabase API: one project, retry adopts, quota error leaves nothing behind |
| Setup steps, re-run until done: keys → Vercel settings → sign-in URLs → starter tables → redeploy | 🧪 | Only the URL and the **publishable** key go to Vercel; secret/service-role keys are never read into Magic's records or copied anywhere. Starter table (`profiles`) has RLS and own-row policies |
| Tables view + security check (RLS off, locked, open-to-anon rules) → Security findings, auto-resolved when fixed | 🧪 | Runs as Supabase's read-only user |
| Database changes: SQL review (deletes, RLS off, tables without RLS, open grants) → approval → applied exactly as shown | 🧪 | Refused if the website's database changed since the request; expired/rejected requests can't run |
| Disconnect | 🧪 | Revokes the grant at Supabase (experimental endpoint, best effort), deletes sign-in tokens, keeps the database password |
| UI: Supabase card on Connections, Database page (setup progress with auto-check, tables, security, change form with auto-saved draft), approval page, dashboard "Approval needed" links | 🧪 | Type-checked and built; not clicked through against real Supabase |
| MCP (live stage 5): `magic_get_database`, `magic_create_database`, `magic_get_database_schema`, `magic_check_database_security`, `magic_plan_migration`, `magic_get_approval`; Supabase in `magic_check_connections` and `magic_get_infrastructure` | 🧪 | `magic_plan_migration` is now a *write* (it creates a request); `magic_apply_migration` moves to Stage 6 workflows |
| Against a real Supabase organization | ⏳ | Needs Magic's Supabase OAuth app created and its env vars set |

"🧪" for Stage 5 means unit tests plus a service-level run against local
Postgres and **in-process fake Supabase and Vercel APIs**. No real Supabase
organization has been used yet.

**To confirm on the first real connection** (Supabase's docs are silent or
disagree): whether the token endpoint wants client credentials as HTTP Basic
(the guide) or in the body (the API reference). Magic sends Basic and retries
once with body credentials on `invalid_client`. Also: the access token
lifetime (Magic honours `expires_in`, else assumes 50 minutes), whether refresh
tokens rotate (Magic stores whatever comes back), the exact free-plan error
text (Magic treats 402 and "limit/maximum/quota" 400s as the free-plan limit),
and whether `uri_allow_list` accepts the single `https://site/**` entry Magic
sends. Projects are created without a region, so Supabase picks its default;
`region` is deprecated and the new `region_selection` shape isn't documented.

### Verification run (Stage 5)

* `npx tsc --noEmit`: clean · `npm run build`: success · HTTP smoke on `next start` (signed-out redirects, unbuilt providers 404)
* `npm run test:magic`: 72/72 · `npm run test:magic:db`: 5 SQL suites pass
* Service e2e (not committed): Supabase 13/13, Vercel 14/14 and GitHub 11/11 (re-run)

### To activate Stage 5

1. In a Supabase organization you control, open Organization settings → OAuth Apps → Add application.
   Redirect URI `https://guestlistsocial.com/api/magic/oauth/supabase/callback`. Scopes: Organizations (read),
   Projects (read/write), Database (read/write), Auth (read/write), Secrets (read).
2. Set `MAGIC_SUPABASE_OAUTH_CLIENT_ID` and `MAGIC_SUPABASE_OAUTH_CLIENT_SECRET` in Vercel (Production) and redeploy.
3. `/magic/connect` → Connect Supabase → choose the organization → project → Database → Set up a database →
   review the cost and approve.

## Stage 6: Workflow engine (PR #449, merged)

| Item | Status | Notes |
|---|---|---|
| Schema (`20261211_magic_workflow.sql`): one live setup per website (a partially complete one no longer blocks a new one), one queued/running job per workflow, steps remember when they started waiting and which approval they're waiting on | 🧪 | Applies + replays; `workflow_rls.sql` |
| Job claiming `magic_claim_jobs`: due jobs only, `FOR UPDATE SKIP LOCKED`, locks older than 5 minutes re-queued, service role only | 🧪 | `workflow_rls.sql`: second worker gets nothing; stale lock recovered; browsers can't call it |
| Supabase pg_cron `magic-workflow-tick` (every minute) → `/api/magic/cron/tick` through the existing `call_app_cron` | 🧪 | Route needs `Authorization: Bearer CRON_SECRET` (constant-time compare, fails closed if unset; no `x-vercel-cron` shortcut). Does nothing until `cron_runtime_config` has `app_url` + `cron_secret` |
| Inline "kicks": after an approval, an OAuth connection, Start/Resume, the queued step runs straight away (`after()`), so people aren't waiting for the next minute | 🧪 | The cron is the safety net |
| Engine: start / resume / cancel / status; steps complete, skip, wait or fail; provider outages retried with backoff + jitter, problems the person must fix stop the setup with a plain message; overlong waits stop; cancel mid-step records nothing more; crashed jobs re-queued | 🧪 | Engine e2e (10 checks) with injected step runners against local Postgres |
| The engine acts for the person who started (or last resumed) the setup, only while they're still owner/admin | 🧪 | Role downgraded → no step runs, setup stops, Resume by an owner continues |
| Real step runners: repo → starter → database (asks for approval, waits) → migrations → Vercel project → env → Git link → deploy → live check → sign-up check → security → project notes | 🧪 (services) | Each runner calls the Stage 3–5 services, which have their own e2e; the live-site check only fetches `https://*.vercel.app` or the site's own domain. Domain and email steps are honestly *skipped (comes in Stage 7)* → setup ends "partially complete" when the plan needs them |
| Website page: live setup progress (Start, Resume, Check again, Stop) | 🧪 | Type-checked and built; polls every 4 s while running, 15 s while waiting. No form fields |
| MCP (live stage 6): `magic_execute_setup` (write), `magic_get_setup_status`, `magic_resume_setup`, `magic_verify_infrastructure`; "Run Magic" now continues into the setup | 🧪 | `magic_apply_migration` removed: database changes go through `magic_plan_migration` → approval |
| Full "Run Magic" against real GitHub + Vercel + Supabase accounts | ⏳ | Needs the Stage 3–5 apps registered and the cron configured |

### Verification run (Stage 6)

* `npx tsc --noEmit`: clean · `npm run build`: success · tick route returns 401 without the secret
* `npm run test:magic`: 79/79 · `npm run test:magic:db`: 6 SQL suites pass
* Service e2e (not committed): workflow engine 10/10; GitHub 11/11, Vercel 14/14, Supabase 13/13 re-run

### To activate Stage 6

1. Merge: the "Apply DB migrations" workflow applies `20261211_magic_workflow.sql` and schedules `magic-workflow-tick`.
2. Make sure `CRON_SECRET` is set in Vercel (Production) and that `cron_runtime_config` has `app_url`
   (`https://guestlistsocial.com`) and the same `cron_secret` (both already used by the existing crons).
3. On a website with answered questions → **Start setup**. Or in Claude: "Run Magic".

Note (not changed here): the older, non-Magic cron routes still accept a spoofable `x-vercel-cron` header.

## Stage 7a: Domains (merged, #451)

| Item | Status | Notes |
|---|---|---|
| Schema (`20261212_magic_domains.sql`): domains record their Vercel project, exact missing records and last problem; `magic_domain_orders` (one order per approval, one live order per domain); one pending purchase request per website | 🧪 | Applies + replays; `domains_rls.sql` |
| Connect a domain the customer owns: apex + www (the other redirects with a **308**), main address chosen by the customer; adopts an address already on the project; clear message if it's on another Vercel project | 🧪 | Endpoints checked against Vercel's OpenAPI (2026-12-12) |
| Exact DNS records from Vercel (`/v6/domains/{d}/config` recommendedIPv4/CNAME, ownership TXT from the project domain's `verification`), copy buttons, auto-check every minute on the page | 🧪 | Never hard-coded IPs |
| Workflow C (domain already on Vercel DNS): Magic adds a missing A/CNAME itself, **only if no record exists for that name**; an existing record is reported, never replaced | 🧪 | Replacing records with approval and nameserver moves are Stage 8 |
| HTTPS check (TLS handshake to the address, only once Vercel says it points at the website); live URL moves to the main domain when connected + HTTPS | 🧪 | |
| Remove an address (and anything redirecting to it) from the Vercel project; DNS untouched | 🧪 | Confirmation dialog |
| Buy a domain: availability + price → registration details form (auto-saved draft) → **approval** (exact name, price, renewal, registrant) → purchase → order follow-up → auto-connect | 🧪 | Order row written before the purchase call; the POST is never retried; an unclear answer is marked "unknown" and reconciled by looking the domain up, never repeated; a changed price buys nothing. Registrant phone/email/address removed from the approval once sent. TLDs needing extra registry details are refused up front |
| Setup step `configure_domain`: connects the plan's domain, waits for DNS (rechecks every 1 → 5 → 15 min, up to 3 days), completes when every address works over HTTPS | 🧪 | No longer "not available yet" |
| MCP (live stage 7): `magic_check_domain_availability`, `magic_connect_domain` (write), `magic_check_dns`. Buying is web-only (no contact details through Claude) | 🧪 | Email tools went live in Stage 7b |
| Against a real Vercel account and domain | ⏳ | Needs the Vercel integration (with the Domains scope) and a real domain. Whether an integration token may call the registrar is **unverified**; if not, Magic says so and links to vercel.com/domains |

### Verification run (Stage 7a)

* `npx tsc --noEmit`: clean · `npm run build`: success
* `npm run test:magic`: 91/91 · `npm run test:magic:db`: 7 SQL suites pass
* Service e2e (not committed): domains 8/8 (fake Vercel API + fake DoH + fake site); workflow 10/10, Vercel 14/14, Supabase 13/13, GitHub 11/11 re-run

### To activate Stage 7a

1. Merge: the migration applies automatically.
2. The Vercel integration needs the **Domains** scope (it was listed in the Stage 4 setup). Customers who installed it
   without that scope must accept the updated permissions in Vercel.
3. Website → Domains → Connect a domain you own, or Buy a new domain.

## Stage 7b: Email with Resend (PR #452, merged)

| Item | Status | Notes |
|---|---|---|
| Resend OAuth 2.1 + PKCE (scope `full_access`), no operator setup: Magic serves its own **Client ID Metadata Document** at `/api/magic/oauth/clients/resend.json` and uses that URL as the client_id (Resend's preferred method). A pre-registered confidential client can be used instead via env | 🧪 | Checked against resend.com/docs (2026-12-12). Needs an https origin, so it doesn't work on http://localhost |
| Tokens encrypted; refresh tokens **rotate** and replaying an old one revokes the grant, so renewal is single-flight behind a DB lease and the new refresh token is stored before use; a dead grant marks the connection "reconnect" | 🧪 | e2e: three concurrent requests → one refresh |
| Schema (`20261213_magic_email.sql`): email setup gains its Resend connection, region, exact records, per-step progress, key id (never the key), lease; one email setup per website | 🧪 | Applies + replays; `email_rls.sql` |
| Register the sending domain at Resend (default: the website's own domain, www stripped), or adopt it if this Resend team already has it; region choice; clear message if another Resend team owns it or the plan's domain limit is reached | 🧪 | |
| Exact SPF (MX + TXT on `send`) and DKIM records from Resend's answer, copy buttons, page re-checks every minute; Resend asked to verify (at most every 10 minutes) | 🧪 | Never hard-coded |
| Domain on Vercel DNS: Magic adds the records itself, **additively** (never replaces an MX, a CNAME, or a different SPF at the same name), plus DMARC `p=none` only when the domain has no DMARC. Elsewhere: records-only guidance, DMARC recommended | 🧪 | |
| Once verified: a **sending-only key limited to the domain** → saved as `RESEND_API_KEY` (Vercel "sensitive") + `EMAIL_FROM` → website republished if possible → database sign-in emails through Resend SMTP (only if the website has accounts and **no other SMTP server** is set) → one test email to the account owner, sent with the website's own key | 🧪 | A `RESEND_API_KEY` Magic didn't set is never overwritten. Each step recorded and retried on its own |
| Email page: connect Resend, set up (domain, From address, sender name, region; auto-saved draft), records, checks, steps, send test, "stop managing in Magic" (nothing at Resend or Vercel is deleted) | 🧪 | |
| Setup step `configure_email`: waits for Resend to be connected, sets up, waits for DNS (1 → 5 → 15 min, up to 3 days), finishes; skipped honestly when the website has no domain | 🧪 | No longer "not available yet". Resend is now asked for up front (with GitHub/Vercel/Supabase) when the plan sends email |
| MCP (live stage 7): `magic_configure_email` (write), `magic_verify_email_domain` (read-only: changes nothing outside Magic), `magic_send_test_email` | 🧪 | API keys are never shown to Claude |
| Against a real Resend account and domain | ⏳ | Needs a real Resend team. Which team the consent screen grants is **unverified** (no documented endpoint names it); Magic labels the connection "Resend" |

### Verification run (Stage 7b)

* `npx tsc --noEmit`: clean · `npm run build`: success
* `npm run test:magic`: 116/116 · `npm run test:magic:db`: 8 SQL suites pass (migrations apply + replay)
* Service e2e (not committed): email 14/14 (fake Resend API + OAuth, Vercel, Supabase Management API, Supabase Auth admin, DoH); workflow 10/10, domains 8/8, Vercel 14/14, Supabase 13/13, GitHub 11/11 re-run

### To activate Stage 7b

1. Merge: the migration applies automatically. Nothing to register with Resend.
2. Optional: to use a pre-registered confidential client instead of the metadata document, register one with
   `POST https://api.resend.com/oauth/register` (redirect URI `https://guestlistsocial.com/api/magic/oauth/resend/callback`,
   scope `full_access`, `token_endpoint_auth_method` `client_secret_basic`) and set `MAGIC_RESEND_OAUTH_CLIENT_ID` and
   `MAGIC_RESEND_OAUTH_CLIENT_SECRET`. `MAGIC_RESEND_DISABLED=1` switches Resend off.
3. Connections → Resend → Connect, then Website → Email → Set up email.

## Stage 8a: Maintenance — health, diagnose, repair, rollback (merged, PR #457)

| Item | Status | Notes |
|---|---|---|
| Health check across every service (accounts, setup, GitHub repo, Vercel deployments + rollback state, live address, each domain + HTTPS, Supabase status/services/size, email). **Reads only** from the platforms; each run recorded in `magic_health_checks` (grouped by `run_id`), summary on the project | 🧪 | e2e asserts no provider write during a check |
| Scheduled checks: pg_cron `magic-health-hourly` → `/api/magic/cron/health` (CRON_SECRET), up to 10 live websites not checked in 24 h, as the account owner with **read-only** rights; 30-day retention | 🧪 | Never repairs anything |
| Diagnose: fresh check, focus from the person's own words, failed-build log clues (missing package, type error, missing setting, dependency conflict, memory, lint), grouped runtime errors | 🧪 | Deterministic rules; Claude does the explaining |
| Runtime errors: Vercel `GET /v1/projects/{id}/deployments/{id}/runtime-logs` (stream), read for a few seconds, grouped, redacted; only deployments Magic recorded for this website | 🧪 | Vercel documents no filters/limits; Magic reads ≤ 512 KB |
| Database health: Supabase `GET /v1/projects/{ref}`, `/health?services=db,auth,rest,storage`, size via the read-only query endpoint | 🧪 | |
| Repairs: `auto` (publish again, finish database setup, re-check domains/email, continue setup) run when asked; `approval` (roll back, undo rollback, wake paused database) only create a request; `manual` (reconnect). Only repairs the **current** check calls for run | 🧪 | |
| Rollback / undo with approval: `POST /v1/projects/{id}/rollback/{dpl}` and `POST /v10/projects/{id}/promote/{dpl}`; state from `?rollbackInfo=true` → `lastAliasRequest`. Approval page warns that Vercel stops auto-publishing after a rollback, Hobby = previous version only, and database changes aren't rolled back. Refuses if the website moved Vercel project since the request | 🧪 | Checked against vercel.com/docs (2026-12-12) |
| Wake a paused database with approval: `POST /v1/projects/{ref}/restore`; 402 explained (free-project limit / plan) | 🧪 | Checked against supabase.com/docs (2026-12-12) |
| Schema (`20261214_magic_maintenance.sql`): `run_id`/`area` on health rows, `health_status`/`health_checked_at` on projects (customers can't change them: trigger), cron job | 🧪 | Applies + replays; `maintenance_rls.sql` |
| UI: new **Health** tab (check, results, repairs), health card on Overview, "Live version" panel with rollback / undo on Deployments, approval page for both new actions | 🧪 | |
| MCP (live stage 8): `magic_health_check`, `magic_diagnose`, `magic_plan_repair`, `magic_get_runtime_errors`, `magic_get_database_health` (read-only), `magic_execute_repair`, `magic_rollback_deployment` (approval-gated) | 🧪 | 8b tools went live in Stage 8b |
| Against real Vercel/Supabase accounts | ⏳ | Runtime-log stream framing and rollback job timing are per the docs, not yet seen live |

### Verification run (Stage 8a)

* `npx tsc --noEmit`: clean · `npm run build`: success
* `npm run test:magic`: 130/130 · `npm run test:magic:db`: 9 SQL suites pass (migrations apply + replay)
* Service e2e (not committed): health 13/13 (fake Vercel, Supabase Management API, live site); workflow, Vercel, Supabase, domains, email, GitHub re-run

### To activate Stage 8a

1. Merge: the migration applies automatically and schedules `magic-health-hourly` (needs pg_cron + `call_app_cron`, as for the workflow tick).
2. Nothing to register. Uses the existing `CRON_SECRET`.

## Stage 8b: DNS moves, redirects, security audit, backups, costs (PR #460, merged)

| Item | Status | Notes |
|---|---|---|
| DNS snapshot from public DNS (fixed DoH resolver): apex A/AAAA/MX/TXT/CAA/NS, www, mail, send, autodiscover, `_dmarc`, common DKIM selectors, `_vercel`, plus every name Magic set up. A records behind a CNAME are dropped. Saved in `magic_dns_snapshots` | 🧪 | Honest limit shown every time: public DNS can't list a whole zone |
| Nameserver move plan (`magic_plan_nameserver_migration`): what to copy, what's skipped (apex NS; addresses connected to the website, which Vercel answers for) and why; after the move, compares with the last pre-move snapshot and flags lost records (email ones critical) | 🧪 | |
| Prepare Vercel DNS with approval (`vercel.prepare_dns_zone`): `POST /v7/domains {method:"add",zone:true}` if needed, then `POST /v2/domains/{d}/records` for each missing record (MX with `mxPriority`); never replaces; post-change snapshot from the Vercel API; result shows Vercel's `intendedNameservers` | 🧪 | **The nameserver switch stays with the person at their registrar** (only Vercel-registered domains have a nameserver API) |
| Replace blocking records with approval (`vercel.replace_dns_record`): pre-change snapshot; first clash `PATCH /v1/domains/records/{id}`, extra address records at the same name `DELETE`; refuses if any record changed since the request | 🧪 | |
| Redirects with approval (`vercel.set_redirects`): `PATCH /v9/projects/{id}/domains/{d}` main address first (no loop), partner → 308; Magic's domain rows and `primary_domain` follow | 🧪 | |
| Security audit (`magic_security_audit`): GitHub (public repo, Dependabot alerts, secret scanning), Vercel (`NEXT_PUBLIC_` secrets, plain-text secrets, open preview links), Supabase (security advisor lints, sign-up/password rules, RLS), live-site headers (HSTS, nosniff, framing, referrer), email DNS (DMARC/SPF). Findings recorded per source prefix; a source that couldn't be checked keeps its findings open and is shown as "couldn't check" | 🧪 | Supabase advisors endpoint is marked experimental |
| Configuration snapshots (`magic_create_backup`): domains + redirects, DNS records, Vercel setting **names** (never values), live deployment, latest commit, table layout. Newest 20 kept, 180 days | 🧪 | Not a copy of the data: Supabase has no create-backup API |
| Backups list + restore plan (`magic_list_backups`, `magic_plan_restore`): Supabase `GET /database/backups` (daily backups / PITR window), org plan; options: roll back the website, PITR (approval), daily backup via dashboard, CLI dump on Free, settings diff vs a snapshot as manual steps | 🧪 | |
| Point-in-time restore with approval (`supabase.restore_pitr`, `magic_restore_database`): only inside the reported window, re-checked at run time; `POST /database/backups/restore-pitr` | 🧪 | Heavy warnings: data after that moment is lost; offline while restoring |
| Costs (`magic_get_costs`): Vercel `GET /v1/billing/charges` (FOCUS JSONL) filtered to the project's `Tags.ProjectId`; 403 → "not shared" (needs Owner/Billing role); Supabase plan name only; domain purchase price + renewal price/date; Resend/GitHub links | 🧪 | Never estimated |
| Schema (`20261215_magic_stage8b.sql`): `magic_backups.details` (bounded), DNS snapshot bounds, indexes, `magic_prune_snapshots()` + pg_cron `magic-retention-daily` (keeps each domain's newest pre-move baseline) | 🧪 | Applies + replays; `stage8b_rls.sql` |
| UI: Domains (main address, snapshot + move plan, records in the way, snapshot history), Security (run audit, sources), Backups (snapshots, compare, database backups, ways back, PITR form with draft auto-save), new **Costs** tab, approval page for the four new actions | 🧪 | |
| MCP live stage 8.5 ("8b"): read `magic_plan_nameserver_migration`, `magic_security_audit`, `magic_list_backups`, `magic_plan_restore`, `magic_get_costs`; write `magic_create_backup`; approval-gated `magic_prepare_dns_move`, `magic_replace_dns_records`, `magic_configure_redirects`, `magic_restore_database`. Instructions v0.9.0 | 🧪 | Every catalogued tool is now live |
| Project context → `docs/PROJECT_CONTEXT.md` sync in the customer's repo | ⬜ | Deferred: would write to the customer's repository; needs its own approval design |
| Against real Vercel/Supabase/GitHub accounts | ⏳ | MX/SRV create bodies, `ssoProtection`/`passwordProtection` shapes, billing access on Hobby, and GitHub App permissions for `vulnerability-alerts` are per the docs or unverified; unknown answers are reported as "couldn't check" |

### Verification run (Stage 8b)

* `npx tsc --noEmit`: clean · `npm run build`: success
* `npm run test:magic`: 151/151 · `npm run test:magic:db`: 10 SQL suites pass (migrations apply + replay)
* Service e2e (not committed): stage 8b 11/11 (fake Vercel, Supabase Management API, DoH, live site); health 13/13, workflow 10/10, Vercel 14/14, Supabase 13/13, domains 8/8, email 14/14, GitHub 11/11 re-run

### To activate Stage 8b

1. Merge: the migration applies automatically and schedules `magic-retention-daily` (pure SQL, needs pg_cron).
2. Supabase OAuth scopes are fixed on the OAuth app itself: check it grants Database read + write (advisors, backups, PITR) and Auth read (sign-in settings). If they're added later, customers reconnect Supabase. Without them, those audit sources show "couldn't check" and backups show the permission message; nothing breaks.

## Stage 9: Commercial (PR #471, merged)

Decisions: same Stripe account as Guestlist (shared `STRIPE_SECRET_KEY`) but Magic's own prices, webhook endpoint and signing secret; no trial; over the website limit = **block new, keep existing**.

| Item | Status | Notes |
|---|---|---|
| One effective-plan rule (`effectivePlanId`): best of the paid subscription (while `active`/`trialing`/`past_due`), a support-granted complimentary plan (until its end date) and the account row. Used by the website, MCP, the workflow engine and scheduled checks (which previously ignored subscriptions) | 🧪 | Unit + e2e |
| **Security fix**: owners could set `magic_accounts.plan_id` themselves through the owner update policy (it counted towards the plan). Now customers can update only `name` (column grant); plan ids are constrained | 🧪 | `stage9_commercial.sql` caught it |
| Checkout (`startCheckout`): owner only; Stripe customer created once (idempotency key, `metadata.magic_account_id`) and saved before checkout; `mode: subscription` on the Magic price; subscription metadata; returns to `/magic/billing?checkout=…`. A paying account is sent to the portal instead, so nobody gets two subscriptions | 🧪 | |
| Customer portal (`openPortal`): change plan, card, invoices, cancel | 🧪 | Portal configuration (which plans can be switched to) is set in Stripe's dashboard |
| Webhook `/api/magic/stripe/webhook`: raw body + signature (`MAGIC_STRIPE_WEBHOOK_SECRET`), one receipt per event id (redelivery is a no-op; failed attempts retried), re-reads the subscription from Stripe (out-of-order safe), **only Magic prices**, and only via the customer Magic created (metadata alone never moves a plan); an old subscription's cancel can't undo a newer one; `invoice.payment_failed` → activity log | 🧪 | Guestlist's webhook ignores Magic's events (no `teamId`, unknown customer) |
| Feature gating (`requireFeature`): diagnose + runtime errors (advanced diagnostics), Magic Fix, configuration snapshots + PITR (backups), daily monitoring (scheduled checks skip ineligible accounts, narrowed first so free sites can't crowd out paying ones), Claude writing project notes (project memory). **Off until billing is live** (nobody can upgrade yet) | 🧪 | Stopped before any provider call |
| Website limit: existing websites keep working after a downgrade; a new one is refused until under the limit (a draft is resumed) | 🧪 | |
| Usage: successful audited actions counted (`mcp:<tool>`, websites created, setups, deployments, repairs, snapshots, audits) in `magic_usage_events`; admin actions not counted; shown on Billing; pruned after 400 days | 🧪 | Informational: plans are flat-priced |
| Billing page: real buttons (Choose / Switch / Cancel in billing / Manage billing), status (renews/ends, payment overdue), complimentary plan, over-limit notice, this month's activity, what the plan includes | 🧪 | Members see "Ask the owner" |
| Admin: MRR (list price), paying by plan, past due, cancellations (30 days), complimentary count, failed webhooks, funnel (signed up → started → plan ready → setup completed → live → paying), usage (30 days) via `magic_usage_top` | 🧪 | Aggregates only |
| Support tools (platform admins only): `/magic/admin/accounts` (search by name, id, website name/slug/domain), account view (members, plan, websites, setups, activity, usage; never credentials or Stripe ids), complimentary plan grant/revoke with a reason and optional end date, retry a failed setup (acts as the customer who started it; approvals go back to them). **Every view and action is logged in the customer's activity as "admin"**; drafts auto-save | 🧪 | |
| Stripe for customer websites (optional): the owner pastes their keys on the website's **Payments** tab; shape + matching-mode checks, live keys need an explicit tick, existing keys Magic didn't add need a "replace" tick; checked with `GET https://api.stripe.com/v1/account` (401 rejects); saved on Vercel as `STRIPE_SECRET_KEY` (sensitive, production + preview) and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`; Magic stores only the account id/name/mode; form is never draft-saved (password fields, cleared after submit) | 🧪 | Stripe Connect OAuth not used: Stripe marks it not recommended for new platforms |
| Schema (`20261216_magic_commercial.sql`): complimentary plan columns, `stripe_price_id`, `canceled_at`, `last_event_at`, plan-id checks, usage bounds + index, `magic_usage_top()`, `magic_prune_usage()` + pg_cron `magic-usage-retention-daily` | 🧪 | Applies + replays; `stage9_commercial.sql` |
| MCP live stage 9: read-only `magic_get_billing`, `magic_get_payments_status` (no tool takes keys or payment). Instructions v0.10.0 | 🧪 | |
| Team invites (enforcing `maxMembers`, "team access") | ⬜ | Deferred: there is no invite flow yet |
| Against real Stripe (test mode) | ⏳ | Needs the operator steps below; the e2e uses a fake Stripe API with real signature verification |

### Verification run (Stage 9)

* `npx tsc --noEmit`: clean · `npm run build`: success
* `npm run test:magic`: 168/168 · `npm run test:magic:db`: 11 SQL suites pass (migrations apply + replay)
* Service e2e: stage 9 20/20 (fake Stripe API with signed webhooks, fake Vercel); health 13/13, workflow 10/10, stage 8b 11/11, Vercel 14/14, Supabase 13/13 re-run

### To activate Stage 9

Nothing is charged and nothing is gated until all four billing variables are set.

1. Merge: the migration applies automatically and schedules `magic-usage-retention-daily` (pure SQL, needs pg_cron).
2. In Stripe (start in **test mode**): create a product "Magic Setup" with two monthly prices, Builder $19 and Agency $49. Put their ids in `MAGIC_STRIPE_PRICE_BUILDER` and `MAGIC_STRIPE_PRICE_AGENCY`.
3. Add a webhook endpoint `https://<your domain>/api/magic/stripe/webhook` with events `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.payment_failed`. Put its signing secret in `MAGIC_STRIPE_WEBHOOK_SECRET` (separate from Guestlist's `STRIPE_WEBHOOK_SECRET`).
4. `STRIPE_SECRET_KEY` is shared with Guestlist. Configure the customer portal in Stripe (allow switching between the two Magic prices, cancellation at period end).
5. Redeploy. The admin page shows "Magic billing (Stripe): Live". Test with Stripe's test card, then repeat steps 2–3 in live mode.
6. Customer-site Stripe needs no operator setup.

## Stage 10: Hardening (this PR)

Decisions: production changes are applied only with the operator's approval, one step at a time; the service e2e suites are committed and run in CI; sign-up is made launch-ready but **not** switched on (`MAGIC_SIGNUP_ENABLED` stays the operator's call).

| Item | Status | Notes |
|---|---|---|
| Service e2e suites committed (`tests/magic/e2e/*.e2e.test.mts` + `fake-postgrest.mjs`), runner `npm run test:magic:e2e` (refuses non-local databases, resets the DB per suite) | 🧪 | Token-like test values are built at runtime |
| CI: `.github/workflows/magic-tests.yml` runs type check, unit, database, e2e and accessibility jobs on every PR touching Magic (Postgres service container, no secrets, fakes only) | 🧪 | Screenshots uploaded as an artifact |
| **Tenant-isolation sweep** (`isolation.e2e`): every live MCP tool (55) is called by workspace B with workspace A's website, approval, snapshot and setup ids, with arguments generated from each tool's own schema. Asserts: refused as "not found" (ownership checked before anything else), none of A's names/ids/domains in any response, none of A's rows changed (hash of 9 tables), A's provider tokens never sent, A's resources never touched. Plus services refuse A's approval/setup ids | 🧪 | Found 3 tools that answered "nothing set up yet" for another workspace's id (no data leaked): `magic_get_infrastructure`, `magic_verify_infrastructure`, `magic_send_test_email`. Fixed: ownership first |
| Security headers on `/magic/*` and `/api/magic/*`: HSTS, `nosniff`, `X-Frame-Options: DENY`, CSP `frame-ancestors 'none'; base-uri 'self'; object-src 'none'`, `Referrer-Policy`, `Permissions-Policy` (camera, mic, geolocation, payment off) | 🧪 | No `script-src` (Next's inline scripts need nonces); no `form-action` (the OAuth consent redirect to Claude must work) |
| **Failure recovery** (`recovery.e2e`): all four provider clients cut off a hung request, report it as a temporary outage and never repeat a write; reads ride out a brief 5xx; rate limits carry Retry-After. Engine: a worker that died mid-step is reclaimed after its lock goes stale and every step still runs once; a fresh lock is left alone; a provider that keeps failing stops at its attempt limit with a clear message and Resume starts afresh; a step that never answers is timed out and retried | 🧪 | **Fix**: retries after a rate limit now wait at least as long as the provider asked (`retryDelayMs`, capped at 15 min); previously the engine could retry within seconds and burn its attempts |
| **Accessibility + phone size** (`npm run test:magic:a11y`): builds against the fake Supabase, seeds a signed-in workspace, and checks all 29 Magic pages at 390×844 and 1280×900 with axe-core (WCAG 2.1 A/AA), sideways scrolling, and tap-target size (24px); screenshots for review | 🧪 | First run: 100 problems. Fixed: text colour contrast (`--ink-3`, violet, amber darkened to ≥4.5:1), account menu label, keyboard-scrollable tables, small links and the mode toggle. Now clean |
| Performance: 30 foreign-key indexes (lookups by connection, approval → step, job → step, token → client; cascades on account/connection delete). Live deployment views wrote up to 20 rows one request at a time; now one upsert. Hot pages (dashboard, website overview) already run their queries in parallel | 🧪 | `20261221_magic_hardening.sql` (additive, idempotent) |
| Launch readiness on `/magic/admin`: database tables, every Magic pg_cron job present and active, `CRON_SECRET`, encryption key, CAPTCHA, providers, billing, sign-up switch. Names only, never values. `magic_readiness()` is service-role only | 🧪 | `stage10_hardening.sql` |
| Sign-up: already rate-limited (5/h per IP, 3/h per email), CAPTCHA fails closed without a Turnstile secret, drafts keep name + email only (never the password) and clear on submit | 🧪 | Reviewed, no change needed |
| `zod` updated within v4 for a memory-exhaustion advisory (every MCP input is validated with zod) | 🧪 | |
| Next.js advisory (critical, `next` < 16.4.5) and other transitive advisories | ⬜ | Affects all of Guestlist Social, not just Magic: needs its own PR and a full-site check. `npm audit` runs in CI as information until then |
| Against real provider accounts | ⏳ | Still mocked everywhere; see each stage's activation steps |

### Verification run (Stage 10)

* `npx tsc --noEmit`: clean · `npm run build`: success
* `npm run test:magic`: 173/173 · `npm run test:magic:db`: 12 SQL suites pass (migrations apply + replay, incl. `stage10_hardening.sql`)
* `npm run test:magic:e2e`: 11 suites, 135 tests pass (domains, email, github, health, **isolation**, **recovery**, stage8b, stage9, supabase, vercel, workflow)
* `npm run test:magic:a11y`: 29 pages × 2 sizes, no serious/critical axe findings, no sideways scrolling, tap targets ≥24px
* `next start` smoke: security headers present on `/magic`, `/magic/oauth/*` (`no-referrer`) and `/api/magic/*`; Guestlist pages unchanged

### Production rollout checklist (each step needs the operator's yes)

Read-only inspection of production on 2026-12-17: all 32 `magic_*` tables and 13 Magic functions present, pg_cron and `call_app_cron` present, all 8 Magic cron jobs scheduled. Nothing was changed.

1. **Merge** → `db-migrations.yml` applies `20261221_magic_hardening.sql` (indexes + `magic_readiness()`; additive, no data change). If you'd rather apply it by hand first, say so and it will be done as a separate approved step.
2. Open `/magic/admin` → **Launch readiness**: every non-optional row should say Done. Fix anything Missing (usually `CRON_SECRET`, Turnstile keys or a provider's app registration).
3. Check Supabase Auth's email settings (custom SMTP and the confirmation email template) so sign-up confirmation emails are delivered from your domain.
4. Set `MAGIC_SIGNUP_ENABLED=true` in Vercel and redeploy when you're ready to open sign-up.
5. Optional: billing (Stage 9 activation steps).

