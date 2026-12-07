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

## Auth and sessions
* Supabase Auth cookie sessions, refreshed by middleware on `/magic/*`. Sign-up
  is gated by `MAGIC_SIGNUP_ENABLED` and **fails closed without CAPTCHA** unless
  `CAPTCHA_PROVIDER=none`. Honeypot, timing check, and per-IP/per-email rate limits apply.
* Sign-out is POST-only and clears all local form drafts.
* Provider OAuth (Stage 3+): `state` stored hashed with a 10-minute expiry and
  single use, PKCE S256, exact redirect URIs.
* MCP OAuth (Stage 2): PKCE S256, audience-bound short-lived tokens, refresh
  rotation, consent screen naming the Magic workspace.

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

## Rate limiting
Postgres fixed-window limiter (`check_rate_limit`) on sign-up, sign-in and DNS
lookups. MCP and provider calls get per-account limits plus provider-aware
backoff (Stage 2+).

## Admin access
Platform admins see aggregates and integration configuration status (env var
**names**), never customer secrets. Privileged support operations (Stage 9) will
be permission-checked and written to the audit log with `actor_type = 'admin'`.

## Retention and deletion
`magic_purge_expired()` (daily pg_cron) removes expired OAuth states, webhook
digests after 90 days, finished jobs after 30 days, read notifications after 180
days, health checks after 180 days, audit logs after 400 days, and usage after 2
years. Workspace deletion cascades all Magic rows. Customer infrastructure is untouched.

## Dependency scanning
Run `npm audit --omit=dev` in CI (Stage 10 adds it as a required check).
