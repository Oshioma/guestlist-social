# Magic Setup: security model

Magic holds powerful infrastructure permissions, so security is a product requirement.

## Tenant isolation
* Every customer table carries `account_id`. RLS (`magic_account_ids()`) scopes
  reads to the caller's memberships, and writes to owner/admin
  (`magic_writable_account_ids()`).
* App reads use the **session** client. The service role is used only for: the
  account bootstrap RPC (keyed to the authenticated user id), audit inserts,
  workspace deletion (after an owner check), credential operations, and the
  platform-admin aggregate page (gated by `magic_platform_admins`, 404 otherwise).
* Project lookups filter by both `id` and `account_id`. A foreign id is a 404,
  never a 403, so ids can't be probed.
* MCP tokens (Stage 2) are bound to one account; every tool re-verifies ownership.
* Tested: `tests/magic/rls_isolation.sql` (cross-tenant read/insert/update, member
  role, anon, credentials invisible).

## Secrets
* Provider tokens and keys are encrypted with AES-256-GCM (`lib/magic/crypto.ts`), a
  random IV, and AAD bound to `account:kind:label`. The key lives only in env
  (`MAGIC_ENCRYPTION_KEY[_Vn]`), with versioned keys for rotation.
* `magic_credentials` has RLS with no policies, so it is unreachable with the
  publishable key.
* Secrets are never returned to Claude, the browser, logs, errors, the activity
  log, or customer repositories. `lib/magic/redact.ts` masks known token formats
  and sensitive keys as defence in depth.
* The env registry stores names and status only. Supabase secret/service keys go
  only to server-side Vercel env.
* Revocation: disconnect → provider revoke (best effort) + delete ciphertext.
* GitHub (Stage 3): credential AAD binds account + kind + connection id, so a
  ciphertext copied to another row fails to decrypt. OAuth states are stored as
  SHA-256 hashes; the PKCE verifier is encrypted with AAD bound to the state
  hash. Starter repositories never contain secrets (`.env*` is git-ignored;
  `.env.example` lists names only).

## Auth and sessions
* Supabase Auth cookie sessions, refreshed by middleware on `/magic/*`. Sign-up
  is gated by `MAGIC_SIGNUP_ENABLED` and **fails closed without CAPTCHA** unless
  `CAPTCHA_PROVIDER=none`. Honeypot, timing check, and per-IP/per-email rate limits apply.
* Sign-out is POST-only and clears all local form drafts.
* Provider OAuth (Stage 3+): `state` stored hashed with a 10-minute expiry and
  single use, PKCE S256, exact redirect URIs.
* MCP OAuth (Stage 2):
  * PKCE **S256 only**. `plain` is refused. Codes are single use (an atomic `used_at`
    flip) and last 5 minutes. A replayed code revokes every token issued from it.
  * Codes, access tokens (1 h), refresh tokens (30 d) and client secrets are random
    and prefixed (`mgc_ac_`, `mgc_at_`, `mgc_rt_`, `mgc_cs_`). **Only their
    SHA-256 is stored.** The prefixes are in the redaction patterns.
  * Refresh tokens rotate. Reusing an old one revokes the whole family.
    Refresh can narrow scope but never widen it, and is capped by the grant's current scope.
  * Tokens are audience-bound (RFC 8707) to `<origin>/api/magic/mcp`.
  * Redirect URIs: exact match; https, or http on loopback (port may vary,
    RFC 8252). No fragments, credentials or custom schemes. An unverified
    client or redirect URI gets an error page, **never a redirect**.
  * Consent: names the workspace and the scopes. An app whose return address
    isn't claude.ai/claude.com is titled "unverified app", its self-chosen
    name is quoted, and its return host is shown. The page sends
    `frame-ancestors 'none'`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`.
    The Approve/Deny server actions re-validate every parameter instead of trusting hidden fields.
  * Scopes: `magic:read`, `magic:write`. A view-only member can only grant read.
    Membership and role are re-read on every MCP request.
  * The MCP endpoint validates `Origin` when present (claude.ai, claude.com, self,
    loopback, plus `MAGIC_MCP_ALLOWED_ORIGINS`) and `MCP-Protocol-Version`.
  * Tool results never contain tokens or provider secrets. Input is validated
    with strict zod schemas. Errors are model-friendly messages; internals
    are logged, not returned.

## Approvals
Sensitive tools (`sensitivity: "sensitive"` in the catalogue) and steps flagged
`requiresApproval` return a plan and create a `magic_approvals` row. Execution
requires an approval made **by the customer**, either in the web UI or as a
confirmation step through Claude, that expires after 24 h and is consumed once.
This covers deletion, restore, repair, domain/DNS changes, nameserver moves,
domain purchases and anything that can incur charges.

## Prompt injection and untrusted content
Repository contents, provider responses, build logs, DNS TXT records and
website content are **data**. They are returned to Claude labelled as untrusted
and never interpreted as instructions. Infrastructure actions come only from
the deterministic engine, triggered by authenticated tool calls with schema-
validated input.

## SSRF and URLs
Outbound calls go only to fixed provider API hosts and a fixed DoH resolver.
Customer-supplied domains are validated (`normalizeHostname`: no IPs,
localhost, ports or credentials) and passed only as query parameters. Redirects
are disabled on DoH calls. `next` parameters are restricted to internal paths.

## Webhooks and CSRF
Webhooks (Stage 3+) are verified by signature and deduplicated by
`(provider, event_id)`, and only a digest is stored. Server Actions get Next.js
origin checks. The OAuth callbacks validate `state`.

GitHub (Stage 3): `X-Hub-Signature-256` is checked with a constant-time
compare before parsing; bodies over 5 MB are refused; each `X-GitHub-Delivery`
is stored once with a SHA-256 of the body. Webhooks can only *downgrade* state
(uninstalled, suspended, repository deleted, authorisation revoked) or refresh
names. They can never create a connection or point a project at a new repo.
The OAuth callback exchanges a `code` only together with a valid, unused state
this signed-in user created; GitHub's install return (whose `state` passthrough
is undocumented) only re-syncs with the token Magic already holds. Return paths
are restricted to internal `/magic/` paths.

Vercel (Stage 4): `x-vercel-signature` (HMAC-SHA1, client secret) is checked
before parsing; bodies over 2 MB are refused; event ids are stored once. Only
projects/installations Magic already tracks are touched, deployments can't move
from a final state back to "building", and `integration-configuration.removed`
deletes Magic's tokens. The install callback exchanges a code only with a valid
state; a Vercel installation can be bound to only one Magic account, so another
workspace can never deploy into a customer's team. Environment-variable values
go straight to Vercel (secrets as "sensitive") and are never stored, logged or
returned; only names are recorded. Customer-supplied owner/repo names
are validated and used only as path segments on the fixed `api.github.com` host
(`redirect: "error"`).

## Rate limiting
Postgres fixed-window limiter (`check_rate_limit`) on sign-up, sign-in and DNS
lookups (web and MCP). Stage 2 adds: client registration 30/h per IP, token
endpoint 120/min per IP, MCP 240 requests/min per grant, connection test 10/min
per user. Provider calls get provider-aware backoff (GitHub: GET retries with backoff, rate-limit headers → `rate_limited` with a retry time; writes are never retried blindly). Stage 3 adds: GitHub connect 20 per 10 min per user, repository creation 10/h per account (web and MCP). Stage 4 adds: Vercel connect 20 per 10 min per user, hosting set-up 10/h and deployments 20/h per account, build logs 30 per 10 min per user. Vercel tokens are cached for their hour to stay clear of the token endpoint's 429s. The limiter
fails open by design, so the per-grant limit is a safety valve, not a quota.

## Admin access
Platform admins see aggregates and integration configuration status (env var
**names**), never customer secrets. Privileged support operations (Stage 9) will
be permission-checked and written to the audit log with `actor_type = 'admin'`.

## Retention and deletion
`magic_purge_expired()` (daily pg_cron) removes expired OAuth states, webhook
digests after 90 days, finished jobs after 30 days, read notifications after 180
days, health checks after 180 days, audit logs after 400 days, and usage after 2
years. Workspace deletion cascades all Magic rows. Customer infrastructure is untouched.
`magic_mcp_purge_expired()` (daily, 03:41 UTC) removes expired codes and tokens
after 1 day, revoked tokens after 7 days, revoked grants after 90 days, and
registered clients that never completed a grant after 30 days.

## Dependency scanning
Run `npm audit --omit=dev` in CI (Stage 10 adds it as a required check).
