# Magic Setup: architecture

Magic Setup (`/magic`) takes a complete beginner from an idea to a working
website with the **fewest possible accounts, authorisations and manual steps**.
Claude communicates intent; Magic's deterministic engine performs real
infrastructure operations through official provider APIs, in the **customer's
own accounts**.

## 1. Repository audit (Stage 1)

| Area | Existing Guestlist Social convention | Magic's approach |
|---|---|---|
| Framework | Next.js 16 App Router, React 19, TS, Tailwind 4, inline styles + scoped CSS | Same. Magic CSS is scoped under `.mg` (`app/magic/magic.css`). |
| Auth | Supabase Auth (`@supabase/ssr`), cookie sessions, `/auth/callback`, `/post-login` role dispatch, invite-only sign-up | Same auth.users. Own sign-up (`MAGIC_SIGNUP_ENABLED`) and sign-in pages. `/post-login` routes Magic-only users to `/magic/dashboard`. |
| Admission | `middleware.ts` deny-by-default for `/app`, `/admin-panel`, `/portal`, `/proofer` | `/magic/*` only refreshes the session in middleware; Magic pages enforce sign-in themselves. A Magic customer gets no Guestlist team/role, so is admitted to nothing in Guestlist. |
| Tenancy | Teams + `visible_client_ids()` RLS; service role bypasses RLS | Own tenancy: `magic_accounts` + `magic_memberships`, `magic_account_ids()` RLS helper. Reads use the session client; the service role only for bootstrap, audit writes, credentials and admin aggregates. |
| Migrations | Date-prefixed SQL in `supabase/migrations`, idempotent, applied by `scripts/apply-migrations.sh` | `20261206_magic_foundation.sql`, same style. |
| Cron | Supabase `pg_cron` + `pg_net` calling `/api/cron/*` with `CRON_SECRET` | Same pattern (user preference: cron on Supabase). Retention runs in pg_cron directly; the workflow tick (Stage 6) calls `/api/magic/cron/tick`. |
| Rate limiting / bot guard | `check_rate_limit()` RPC, honeypot + timing, Turnstile | Reused. |
| Form drafts | `lib/draft-storage.ts`, cleared on sign-out | Reused via `useDraft` (never passwords or card details). |
| Billing | Stripe + `lib/billing/plans.ts` for Guestlist | Separate `lib/magic/config/plans.ts`; same Stripe account, Magic's own prices + webhook (Stage 9, §7f). |

Nothing in Guestlist Social was removed or redesigned. Shared files touched:
`middleware.ts` (a `/magic` branch + matcher), `app/post-login/page.tsx` (honour a
`/magic` `next`, route Magic-only users), `lib/auth/next.ts` (Magic auth routes
can't be a post-login target), `package.json` (test scripts, `tsx`).

## 2. Layers

```
 Claude ──(MCP, OAuth 2.1)──▶ B. Remote MCP server  /api/magic/mcp      (Stage 2)
                                    │
 Browser ──(session cookie)──▶ A. Web app  /magic/*                      (Stage 1)
                                    │  both call the same service layer
                                    ▼
                       lib/magic/server/*  (projects, onboarding, audit, context)
                                    │
                    D. Workflow engine  lib/magic/workflow/*              (Stage 6)
                       persistent state machine + durable jobs (pg_cron tick)
                                    │
                    C. Provider adapters  lib/magic/providers/*           (Stages 3–7)
                       github · vercel (incl. DNS) · supabase · resend · [stripe]
                                    │
                    E. Project intelligence  magic_project_context + repo docs
```

**Extraction boundary.** Everything Magic lives in `app/magic/**`,
`app/api/magic/**` (from Stage 2), `lib/magic/**`, `tests/magic/**`,
`docs/magic/**` and `supabase/migrations/*magic*`. `lib/magic` depends on
Guestlist code only via `lib/supabase/{server,admin}`, `lib/auth/*` (rate limit,
Turnstile, bot guard) and `lib/draft-storage`. These are small and can be copied
when extracting.

## 3. Data model (`20261206_magic_foundation.sql`)

| Table | Purpose | Customer access |
|---|---|---|
| `magic_accounts`, `magic_memberships` | Tenant + roles (owner/admin/member) | read; owner/admin update account |
| `magic_projects` | A website; holds `requirements`, `setup_plan`, `onboarding_step`, `domain_workflow` | read; owner/admin insert/update |
| `magic_provider_connections` | Which provider accounts are connected (metadata only) | read |
| `magic_credentials` | AES-256-GCM ciphertext of tokens/keys | **none** (service role only) |
| `magic_provider_resources` | Every external resource, recorded on creation | read |
| `magic_workflows`, `magic_workflow_steps` | Persistent state machine | read |
| `magic_jobs` | Durable job queue | **none** |
| `magic_approvals` | Plans awaiting explicit approval | read |
| `magic_operation_logs` | Redacted audit log | read |
| `magic_environment_variables` | Env registry: names, destination, visibility, status. **No values.** | read |
| `magic_deployments`, `magic_domains`, `magic_dns_snapshots`, `magic_email_configurations` | Infra state | read |
| `magic_health_checks`, `magic_security_findings`, `magic_backups` | Maintenance | read |
| `magic_project_context` | Project memory for Claude | read; owner/admin write |
| `magic_subscriptions`, `magic_usage_events`, `magic_notifications` | Commercial | read (notifications: own + account-wide) |
| `magic_webhook_events`, `magic_oauth_states`, `magic_platform_admins` | Internal | **none** |

Key constraints: `unique(account_id, idempotency_key)` on workflows; a partial
unique index allows **one live workflow per project and kind**;
`unique(project_id, provider, resource_type, external_id)` on resources;
`unique(provider, event_id)` on webhooks; `unique(project_id, code) where open`
on findings. Retention: `magic_purge_expired()` runs daily via pg_cron.

## 4. Onboarding: one state, two front doors

Answers live in `magic_projects.requirements`. The web wizard
(`app/magic/(app)/onboarding`) and the MCP tools (`magic_start`,
`magic_update_requirements`; Stage 2) both call
`lib/magic/server/projects.ts#updateRequirements`. The next question is
**derived** (`nextUnansweredStep`), so either interface resumes exactly where
the other left off. When complete, `inferSetupPlan()` (pure, unit-tested)
produces the plan. "Not sure" answers never provision a service.

## 5. Domains: Vercel-first, three workflows

| | Situation | What Magic does |
|---|---|---|
| **A** `vercel_url` | No domain | Deploy immediately on `*.vercel.app`. Offer registration later via Vercel's registrar API (with approval: it charges the customer). |
| **B** `external_dns` | Owns a domain, DNS elsewhere | Detect the provider (DoH NS lookup, fixed resolver: SSRF-safe). Add the domain to the Vercel project, show the exact records from `GET /v6/domains/{d}/config`, and verify by public DNS. Offer, never require, a move to Vercel nameservers. |
| **C** `vercel_dns` | Domain already on `ns*.vercel-dns.com` | Automate records, www↔apex redirect, SSL verification and email DNS via the Vercel API. |

**Nameserver migration safety** (B → C): (1) snapshot every public record into
`magic_dns_snapshots` (`pre_migration`); (2) recreate the records on Vercel DNS;
(3) `missingRecords(snapshot, vercelRecords)` must be empty, with email records
(`isEmailRecord`) called out; (4) explicit approval; (5) the customer changes
nameservers at the registrar (or Magic does it via the registrar API for
Vercel-registered domains); (6) a post-change snapshot is compared again.

**Extensibility.** `DnsProviderAdapter` (`lib/magic/dns/types.ts`) is the only
interface the domain workflow uses. `vercel` (automated) and `manual`
(instructions + verification) ship in Stage 7. Cloudflare or Route 53 can be
added later as new adapters. **Cloudflare is not implemented now.**

### 5a. What Stage 7a implements

`lib/magic/server/domains.ts` (pure helpers in `lib/magic/providers/vercel/domains.ts`):

* **Connect**: `POST /v10/projects/{id}/domains` for the main address, then its partner with
  `redirect` + `redirectStatusCode: 308`. A 409/400 first checks `GET /v9/projects/{id}/domains/{d}`
  and adopts the address if it's already on this project.
* **Check**: project domain (`verified`, `verification[]`; `POST …/verify` when unverified) +
  `GET /v6/domains/{d}/config?projectIdOrName=` → `dnsInstructions()` (TXT ownership, A for the apex
  from `recommendedIPv4` rank 1, CNAME for subdomains from `recommendedCNAME` rank 1). Results are
  stored on `magic_domains.instructions`.
* **Workflow C**: on Vercel nameservers, missing A/CNAME records are created with
  `POST /v2/domains/{apex}/records`, only when `GET /v5/domains/{apex}/records` shows no address
  record for that name.
* **HTTPS**: a HEAD request to `https://{host}/` (redirects not followed) once Vercel reports the
  address configured; success moves `magic_projects.live_url` to the main domain.
* **Buy**: availability, price (`purchasePrice` must be a number), contact-info schema (extra TLD
  fields → refused) → `magic_approvals` (`vercel.buy_domain`, risk high) → on approval:
  `magic_domain_orders` row (`submitting`) → `POST /v1/registrar/domains/{d}/buy` (no retries) →
  `GET /v1/registrar/orders/{id}`; an order with no id is reconciled via `GET /v5/domains/{d}`.
* **Setup step** `configure_domain` waits with `pace: "dns"` (1 → 5 → 15 min rechecks, 3 days max).

### 5b. Email (Stage 7b)

`lib/magic/server/email.ts`, provider code in `lib/magic/providers/resend/` (`config`, `oauth`, `api`, and the
pure `email.ts`).

* **Connection.** One Resend connection per workspace. Magic's client_id is, by default, the URL of its own
  metadata document (`/api/magic/oauth/clients/resend.json`), stored on the connection so background renewals
  use the same id. Access tokens last 15 minutes; refresh tokens rotate, so renewal is serialised behind
  `refresh_lock_until` and the new refresh token is written first.
* **One `magic_email_configurations` row per website** holds the Resend domain id, region, From details, the
  exact records (Resend's, plus the DMARC recommendation), SPF/DKIM/DMARC status and per-step progress
  (`dns`, `api_key`, `vercel_env`, `supabase_smtp`, `test_email`). A row lease stops two checks creating two keys.
* **`configureEmail`** registers or adopts the domain, then calls **`checkEmail`**, which: reads the domain from
  Resend → (not verified) adds missing records on Vercel DNS when the domain's nameservers are Vercel's, never
  replacing anything → asks Resend to verify (≤ every 10 min) → (verified) creates a `sending_access` key with
  `domain_id`, stores it encrypted (project-scoped `api_key` credential), sets `RESEND_API_KEY`/`EMAIL_FROM` on
  Vercel unless someone else's `RESEND_API_KEY` is there, points Supabase Auth SMTP at `smtp.resend.com:465`
  unless another SMTP host is set (`configureAuthSmtp` in `supabase.ts`), and sends one test email with the
  website's key (idempotency key per attempt). `readOnly` refreshes statuses only.
* **Removal** forgets Magic's row and its copy of the key; nothing at Resend or Vercel is deleted, so the
  website keeps sending. Disconnecting Resend revokes the grant and deletes the tokens but keeps websites' keys.

## 6. Workflow engine (Stage 6)

Steps are fixed in `lib/magic/workflow/definition.ts` and filtered by the plan:
collect requirements → determine services → check/request authorisations →
create repo → starter code → (create DB → migrations) → create Vercel project →
env vars → connect GitHub↔Vercel → deploy → verify → (domain) → (email) →
(verify auth) → security checks → docs → complete.

* States: pending, awaiting_authorisation, awaiting_approval, queued, running,
  retrying, awaiting_external_verification, failed, partially_complete,
  completed, cancelled.
* Execution: each step is a `magic_jobs` row; at most one queued/running job
  per workflow (unique index). A Supabase pg_cron job (`magic-workflow-tick`)
  calls `/api/magic/cron/tick` every minute via `call_app_cron`; the tick runs
  for up to ~50 s, claiming one job at a time with `magic_claim_jobs`
  (`FOR UPDATE SKIP LOCKED`, stale locks re-queued after 5 minutes). Server
  actions, MCP tools and OAuth callbacks also "kick" the queue with `after()`
  so the next step usually starts immediately. No long-running HTTP request.
* Step outcomes (`lib/magic/workflow/logic.ts`): completed, skipped (optionally
  `notAvailableYet` → workflow ends `partially_complete`), waiting
  (authorisation / approval / external verification, rechecked on a schedule
  and bounded by a maximum wait), or an error.
* Errors: `classifyFailure` sends validation, permission, quota and not-found
  problems to the person (setup stops, project → attention, Resume restarts the
  step afresh); everything else retries with exponential backoff + full jitter
  up to the step's `max_attempts`.
* Identity: the engine acts as `via: "system"` for the workflow's `created_by`
  (the person who started or last resumed it), re-checked as owner/admin before
  every step.
* Idempotency: runners call the Stage 3–5 services, which reconcile before
  creating (resources recorded in `magic_provider_resources`, deterministic
  names, adopt-after-crash). Cancelling mid-step discards the step's outcome.
* `create_database` asks for an approval and waits; the approval page's
  "Approve" runs the creation and kicks the queue.

## 7. MCP server (Stage 2)

Target: MCP **2025-11-25** over Streamable HTTP (also answers 2025-06-18 and
2025-03-26 clients). Stateless, JSON responses only (no SSE, no
`Mcp-Session-Id`), so it scales on serverless functions. Magic is its own
OAuth 2.1 authorisation server; the customer signs in with their normal Magic
(Supabase Auth) session.

```
Claude ──POST /api/magic/mcp (no token)──▶ 401  WWW-Authenticate: Bearer resource_metadata="…"
       ──GET /.well-known/oauth-protected-resource/api/magic/mcp──▶ { resource, authorization_servers:[<origin>/api/magic/oauth] }
       ──GET /.well-known/oauth-authorization-server/api/magic/oauth──▶ endpoints, S256, DCR
       ──POST /api/magic/oauth/register──▶ client_id (public client, no secret)
browser──GET /magic/oauth/authorize?…──▶ sign in if needed → consent → Approve
       ◀─302 https://claude.ai/api/mcp/auth_callback?code&state&iss
Claude ──POST /api/magic/oauth/token (code + PKCE verifier)──▶ access (1 h) + refresh (30 d, rotating)
       ──POST /api/magic/mcp  Authorization: Bearer mgc_at_…──▶ initialize / tools/list / tools/call
```

| Piece | File |
|---|---|
| Pure OAuth rules (scopes, PKCE, redirect + resource checks, DCR validation, metadata) | `lib/magic/mcp/oauth.ts` |
| Codes/tokens/grants persistence (hash-only, atomic single use) | `lib/magic/mcp/store.ts` |
| JSON-RPC core (pure, unit-tested) | `lib/magic/mcp/jsonrpc.ts` |
| Tools (adapters over `lib/magic/server/projects.ts`) | `lib/magic/mcp/tools.ts` |
| Token → actor (membership + plan re-read per request) | `lib/magic/mcp/actor.ts` |
| Routes | `app/api/magic/mcp`, `app/api/magic/oauth/*`, `app/magic/oauth/authorize` |
| Tables | `magic_mcp_clients`, `magic_mcp_grants`, `magic_mcp_auth_codes`, `magic_mcp_tokens` |

Decisions:

* **Path-scoped issuer** (`<origin>/api/magic/oauth`), so Magic never claims
  `guestlistsocial.com`'s root OAuth metadata, which other products may need.
* **DCR only, no CIMD (yet).** Claude uses DCR when CIMD isn't advertised.
  CIMD means fetching a client-chosen URL server-side (SSRF surface). It can be
  added with an allowlisted fetcher once needed.
* **`resource` = request origin + `/api/magic/mcp`**, which equals the URL the user
  pasted. Tokens are audience-bound to it and rejected anywhere else.
* **One live grant per (client, user, account).** Reconnecting updates it.
  Tokens hang off the grant, so revoking the grant (Settings → Disconnect)
  kills every token at once.
* **Service-role client for tools**, because an OAuth token is not a Supabase session. Every
  service function filters by `accountId`, and the e2e suite proves another
  account's project id is "not found".
* **Role is re-checked per request**: removing a member or downgrading to
  `member` takes effect on the next call, not at token expiry.
* Only catalogue tools whose stage has shipped are advertised
  (`liveTools()`); a unit test keeps the catalogue and implementation in sync,
  and no approval-gated tool can go live before the approval flow exists.
* Results: text summary + `structuredContent`, redacted, capped at 100k chars
  (Claude's cap is 150k); per-tool timeout (30 s default; 240 s is Claude's).

## 7a. GitHub (Stage 3)

* **Identity:** a GitHub App acting through *user* access tokens (8 h, with a
  single-use 6-month refresh token), so repositories are created as, and owned
  by, the customer. Tokens: `magic_credentials` (encrypted), keyed to the
  connection. Refresh is single-flight: `refresh_lock_until` on the connection
  is a 30-second lease taken with a conditional update.
* **Flows:** `/api/magic/oauth/github/start` (authorise, PKCE + state) or
  `?mode=install` (install / change repository access) →
  `/api/magic/oauth/github/callback`. States live in `magic_oauth_states`
  (hash only, verifier encrypted, 10 min, single use, bound to user + account).
* **Installations** (`magic_provider_installations`) say where Magic may create
  repositories. Synced from `GET /user/installations` (Magic's app only) on
  connect, on install return, and before repo creation; webhooks downgrade them.
* **Repository creation** (`lib/magic/server/github.ts`): record `creating` →
  `POST /user/repos` or `/orgs/{org}/repos` (private, `auto_init`) → one Git
  Data tree + commit (trailer `Magic-Setup-Project: <id>`) → fast-forward the
  branch → `active`. Every step is re-entrant: a retry probes the repo and the
  head commit's trailer, so it never makes a second repo or commit. The
  starter is rendered in code (`lib/magic/templates/starter.ts`), not copied
  from a template repository, so it can carry the project's own docs.
* **Detach** only changes Magic's record. **Disconnect** revokes Magic's token.
  Neither touches the customer's repositories.

## 7b. Vercel (Stage 4)

* **Identity:** a Vercel Integration installation (`icfg_…`) on the customer's
  personal account or team, stored as a connection (team id in metadata). One
  live installation maps to one Magic account (unique index). Tokens are 1-hour
  `client_credentials` tokens minted per installation and cached encrypted;
  there are no refresh tokens.
* **Connect:** `/api/magic/oauth/vercel/start` → `vercel.com/integrations/<slug>/new?state=…`
  → `/api/magic/oauth/vercel/callback` (state required; code exchanged once).
* **Hosting** (`lib/magic/server/vercel.ts`): record `creating` → adopt an
  existing project linked to the same repo or create one (`POST /v11/projects`,
  `framework: nextjs`, `gitRepository`) → `active` → first production
  deployment (`POST /v13/deployments`, `gitSource.repoId`) unless one exists.
  Needs Vercel's own GitHub app on the repo owner (a customer-only step).
* **Deployments** are mirrored into `magic_deployments` from webhooks and on
  every read of the hosting/deployments views; the first READY production
  deployment sets `live_url` (shortest production alias) and domain workflow A.
* **Settings:** `setProjectEnv` sends values to Vercel only and records names
  in `magic_environment_variables`.
* **Disconnect** deletes Magic's token and never uninstalls the integration,
  because uninstalling could remove integration-owned settings from a live site.

## 7c. Supabase (Stage 5)

* **Identity:** Magic's OAuth app (PKCE S256). The customer picks one
  organization on Supabase's consent screen; the connection stores it
  (`external_account_id` = org slug). Access tokens are renewed with the
  refresh token under the same DB lease GitHub uses.
* **Approvals first:** `requestDatabase` checks the org's plan
  (`GET /v1/organizations/{slug}`) and its active projects, blocks a free org
  already at two active projects, and creates a `magic_approvals` row with the
  cost notes, steps and the exact starter SQL. Nothing exists at Supabase yet.
* **Create (approved):** record `creating` + store an encrypted generated
  password → adopt a same-named project in the org or `POST /v1/projects`
  (no region: Supabase's default) → poll `GET /v1/projects/{ref}` on page view,
  "Check progress", or `magic_create_database` until `ACTIVE_HEALTHY`.
* **Finish steps** (tracked in resource metadata, re-run until done, one
  runner at a time via `lease_until`): publishable key
  (`/api-keys?reveal=true`) → Vercel env `NEXT_PUBLIC_SUPABASE_URL` +
  `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` → auth `site_url` + `uri_allow_list`
  (`PATCH /config/auth`) → starter migration(s) (`POST /database/migrations`)
  → redeploy. The database is `active` once keys and starter tables are done;
  Vercel/auth steps that were skipped (no hosting/live URL yet) are retried on
  later checks.
* **Reads:** schema via `POST /database/query/read-only`
  (`supabase_read_only_user`); security findings upserted into
  `magic_security_findings` (`db.*` codes) and resolved when fixed.
* **Changes:** `requestMigration` → review + approval → `runApprovedMigration`
  applies the stored SQL to the stored project ref only.
* **Disconnect** revokes the grant (`POST /v1/oauth/revoke`, experimental) and
  deletes sign-in tokens; databases keep running.

## 7d. Maintenance (Stage 8a)

`lib/magic/maintenance.ts` (pure) defines checks (`ok/warn/fail/unknown`), the
repair catalogue and parsers; `lib/magic/server/health.ts` runs them for the
website, MCP tools and pg_cron.

* **Health check** reads from GitHub, Vercel (`?rollbackInfo=true` for rollback
  state), the live URL, each domain's HTTPS, Supabase (`/v1/projects/{ref}`,
  `/health`, size) and Resend (read-only). One run = rows in
  `magic_health_checks` sharing a `run_id`; `magic_projects.health_status`
  holds the summary. Hourly pg_cron job `magic-health-hourly` checks up to ten
  live websites a run, each at most once a day, acting read-only for the owner.
* **Repairs** each have a mode. `auto`: idempotent, nothing removed or replaced
  (`deployLatest`, `advanceDatabase`, `checkDomains`, `checkEmail`,
  `resumeSetup`). `approval`: `vercel.set_production` (rollback/promote) and
  `supabase.restore_project` approvals; the plan stores the exact deployment /
  ref and the Vercel project id, and is refused if either changed. `manual`:
  reconnect. `executeRepairs` re-runs the health check first and only runs
  repairs it still calls for.
* **Diagnose** = health check + focus from the person's words + build-log clues
  for the newest failed production deployment + grouped runtime errors.

## 7e. DNS moves, security, backups, costs (Stage 8b)

Pure rules live in `lib/magic/dns-ops.ts`, `audit-rules.ts`, `backup-plan.ts`
and `costs.ts`; the calls in `server/dns.ts`, `security.ts`, `backups.ts` and
`costs.ts`.

* **DNS**: snapshots come from public DNS (fixed DoH resolver, validated
  labels) or Vercel's records API, and are stored before and after every change
  (`pre_migration`, `pre_change`, `post_change`). Three approvals:
  `vercel.prepare_dns_zone` (add the domain to Vercel DNS, copy missing records,
  never replace), `vercel.replace_dns_record` (re-reads the zone and refuses if
  any record changed), `vercel.set_redirects` (main address first). The
  nameserver switch is the person's, at their registrar.
* **Security audit**: one source per service, each `checked`/`skipped`/
  `unknown`. Findings are coded by source prefix (`gh.`, `vercel.`, `sb.`,
  `web.`, `email.`, `db.`) and only a `checked` source resolves its own stale
  findings.
* **Backups**: Magic configuration snapshots (`magic_backups.details`, names
  never values) plus Supabase's own backups listed live. The only restore Magic
  runs is PITR (`supabase.restore_pitr`), re-validated against the window at run
  time. Daily pg_cron `magic-retention-daily` prunes old snapshots in SQL.
* **Costs**: only provider-reported figures (Vercel FOCUS charges by project
  tag, domain prices); everything else is a plan name or a link.

## 7f. Commercial (Stage 9)

* **Plan**: `effectivePlanId(account.plan_id, subscription)` in `config/plans.ts` is the only rule (paid while entitled, complimentary until `comp_until`, else the account row). `server/entitlements.ts` loads it for every front door and holds `billingLive()` / `requireFeature()`.
* **Billing** (`server/billing.ts`): Checkout and the portal with Magic's own Stripe client (shared key, fetch HTTP client). The webhook (`/api/magic/stripe/webhook` → `handleWebhookRequest`) verifies the signature, records a receipt per event id in `magic_webhook_events` (provider `stripe_magic`), re-reads the subscription from Stripe, ignores non-Magic prices and unknown customers, and writes `magic_subscriptions`. It is the only writer of a paid entitlement.
* **Gates**: `requireFeature(actor, feature)` at the top of the service function (so web and MCP behave the same), before any provider call. Monitoring is filtered in `runScheduledHealthChecks`.
* **Usage**: `audit()` maps successful actions to usage events (`usageEventFor`), so every path is counted once; `server/usage.ts` reads them.
* **Support** (`server/support.ts`, platform admins): search, account view, comp plans, retry failed setups as the original customer; each call audits into the customer's log with actor `admin`.
* **Customer Stripe** (`server/payments.ts`, `payments-rules.ts`): keys pasted on the Payments tab, verified against `api.stripe.com/v1/account`, written to Vercel with `setProjectEnv`; `magic_provider_resources` (provider `stripe`, type `account`) keeps only id, name and mode.

## 7g. Hardening (Stage 10)

* **Ownership first.** Every tool and service that takes a website id loads it through `getProject(actor, id)` (account-scoped) before any forgiving lookup, so another workspace's id is always "not found".
* **Retries.** Provider clients time out every request, retry reads on 5xx/short rate limits and never retry writes. The engine's retry delay is `retryDelayMs(backoff, floor, error)`: never sooner than the provider's Retry-After, at most 15 minutes. Stale job locks (5 minutes) are reclaimed by `magic_claim_jobs`.
* **Batch writes.** Live deployment views record the provider's list with one upsert (`recordDeployments`).
* **Launch readiness.** `lib/magic/server/readiness.ts` combines `magic_readiness()` (tables, pg_cron, Magic jobs) with setting names from the environment into the checklist on `/magic/admin`.
* **Test harness.** `tests/magic/e2e/fake-postgrest.mjs` stands in for PostgREST + the bits of Supabase Auth the app uses, on a throwaway Postgres; the same harness backs the e2e suites and the accessibility run against a real `next build`.

## 8. Project intelligence

`magic_project_context` (summary, architecture, decisions, known issues,
outstanding tasks) is seeded at plan time. From Stage 3 it is mirrored into the
customer repo as `README.md`, `CLAUDE.md`, `AGENTS.md`, `docs/ARCHITECTURE.md`,
`docs/DATABASE.md`, `docs/DEPLOYMENT.md` and `docs/PROJECT_CONTEXT.md`, and it can
be refreshed from the repo + verified infra state.
`magic_get_project_context` serves it to a new Claude conversation ("Magic, load
my restaurant project").

## 9. Ownership and disconnection

All resources are created in the customer's accounts. Disconnecting a provider
revokes Magic's token and deletes the ciphertext; deleting the Magic workspace
deletes Magic's records only. Neither touches the customer's repositories,
projects, databases or domains.
