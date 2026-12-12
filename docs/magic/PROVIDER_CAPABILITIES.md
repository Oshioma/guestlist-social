# Magic Setup: provider capabilities

> Checked against official documentation on **2026-12-06**. Re-verify each provider
> at the start of its build stage: provider APIs change faster than this file.
> Nothing here has yet been exercised against a real authorised account. Every
> integration is **awaiting app registration** (see §Activation) and is **not
> implemented** in Stage 1.

## Simplified stack

| Role | Provider | Tier |
|---|---|---|
| Code + history | GitHub | Core |
| Hosting, deployments, **domains, DNS, SSL, redirects**, env vars, CDN, firewall | Vercel | Core |
| Database, auth, storage | Supabase | Core |
| Transactional email | Resend | Core (only when the site needs it) |
| Payments | Stripe | Optional |
| Extra DNS providers (e.g. Cloudflare), Sentry, Google | not implemented | Future, behind adapters |

Cloudflare is **not** a required or implemented integration. The DNS adapter
boundary (`lib/magic/dns/types.ts`) allows it to be added later.

## Classification key

- **Auto**: fully automated.
- **Auto after auth**: automated once the customer authorises Magic.
- **Manual**: requires manual customer action (Magic gives the exact link or steps, then verifies).
- **Provider approval**: requires the provider to approve or list our app.
- **Unsupported**: not currently supported, or **UNVERIFIED** (do not rely on it).

## Capability matrix

### GitHub (GitHub App, user-to-server tokens)

| Feature | Class | Notes |
|---|---|---|
| Connect account (personal + authorised orgs) | Auto after auth | GitHub App install + "request user authorization during installation". |
| Create private repo in personal account | Auto after auth | Use the **user** token (`POST /user/repos`); installation tokens can't reliably do this (UNVERIFIED for installation tokens). |
| Create repo in an org | Auto after auth | Org must install the app; org policy may require owner approval → **Manual**. |
| Generate from starter template | Auto after auth | `POST /repos/{tmpl_owner}/{tmpl}/generate`, or push the scaffold as a single tree and commit (preferred: 80 writes/min secondary limit). |
| README, .gitignore, docs, CLAUDE.md, AGENTS.md | Auto after auth | Part of the initial commit. |
| Branch strategy (main + preview branches) | Auto after auth | Branch protection on private repos needs a paid GitHub plan. Skip it on Free. |
| GitHub Actions workflows | Auto after auth | Needs `Workflows: write`. |
| Inspect commits | Auto after auth | |
| Connect existing repository | Auto after auth | Customer chooses repos at install time. |
| Install **Vercel's** GitHub App | **Manual** | Required for Git-linked Vercel deploys. Our app cannot install another app. Deep-link and verify. |
| Token expiry | n/a | User tokens last 8 h; refresh tokens last 6 months and are single-use (rotate). |

### Vercel (connectable-account Integration; Sign in with Vercel API permissions are private beta)

| Feature | Class | Notes |
|---|---|---|
| Connect account / team | Auto after auth | Install link `vercel.com/integrations/<slug>/new`. Store `installation_id`; mint **1-hour** tokens via `client_credentials`. No refresh tokens. |
| Marketplace listing | Provider approval | Needs 500+ installs. **Not required**: link-install works once the integration is submitted. |
| Create project linked to GitHub repo | Auto after auth + Manual | `POST /v11/projects` with `gitRepository`. Needs Vercel's GitHub App on the repo (manual). |
| Framework, build and install commands | Auto after auth | Project create/`PATCH /v9/projects/{id}`. |
| Environment variables (prod/preview/dev) | Auto after auth | `POST /v10/projects/{id}/env`. Needs `global-project-env-vars` scope to manage non-integration vars. |
| Trigger initial deployment | Auto after auth | `POST /v13/deployments` with `gitSource`; poll state → READY. |
| Build logs | Auto after auth | `GET /v3/deployments/{id}/events`. Redact before returning. |
| Live URL | Auto after auth | From the deployment / project aliases. |
| Rollback / promote | Auto after auth | `POST /v1/projects/{id}/rollback/{deploymentId}`. **Requires customer approval** in Magic. |
| **Workflow A**: no domain, `*.vercel.app` | Auto after auth | Default production alias. |
| Domain availability + price | Auto after auth | `GET /v1/registrar/domains/{d}/availability`, `/price`. |
| **Register a domain** | Auto after auth + approval | `POST /v1/registrar/domains/{d}/buy` (`autoRenew`, `years`, `expectedPrice`, `contactInformation`) charges the customer's Vercel payment method; follow with `GET /v1/registrar/orders/{id}`. Errors are top-level `{code, message}` (e.g. `expected_price_mismatch`). **Always explicit approval.** Whether an *integration* token may call the registrar is UNVERIFIED. |
| **Workflow B**: add external domain to project | Auto after auth | `POST /v10/projects/{id}/domains`. |
| Workflow B: DNS records at another provider | **Manual** | Magic shows the exact records from `GET /v6/domains/{d}/config` (`recommendedIPv4`/`recommendedCNAME`; never hard-coded), then verifies with public DNS. |
| Workflow B: optional nameserver move to Vercel | Manual (at registrar) + approval | Snapshot all records first, recreate them on Vercel DNS, verify nothing is missing (`missingRecords`), then ask the customer to change nameservers. |
| **Workflow C**: DNS record CRUD | Auto after auth | List `GET /v5/domains/{d}/records`, create `POST /v2/domains/{d}/records` (checked 2026-12-12). Magic only adds, never replaces (Stage 7a). Only effective on `ns1/ns2.vercel-dns.com`. Requires the `domain` scope. |
| Workflow C: nameservers for a Vercel-registered domain | Auto after auth + approval | `PATCH /v1/registrar/domains/{d}/nameservers`. |
| www ↔ apex redirect | Auto after auth | `redirect` + `redirectStatusCode` on the project domain. |
| Other URL redirects | Auto after auth | Prefer `redirects` in `vercel.json` (version-controlled). Bulk-redirects API scope is UNVERIFIED for integrations. |
| SSL certificates | Auto | Issued by Vercel once DNS resolves; Magic verifies. |
| Email DNS records (SPF/DKIM/DMARC/MX) | Auto after auth (C) / Manual (B) | Never overwrite existing MX/TXT. Plan → approval → apply. |
| CDN / caching | Auto | Vercel default. |
| Firewall config | **Unsupported (UNVERIFIED)** | Not in the integration scope list; it is in the Sign in with Vercel beta permissions. |
| Webhooks | Auto | Deployment, project and domain events; verify signature. |
| Hobby plan | n/a | **Non-commercial only**: business sites need Pro ($20/seat/month). Disclose before setup. |

### Supabase (OAuth app + Management API)

| Feature | Class | Notes |
|---|---|---|
| Connect account, list orgs | Auto after auth | OAuth 2 + PKCE. Token lifetime UNVERIFIED (sample says 86400 s); refresh supported. |
| Create project (region, db password) | Auto after auth + approval | `POST /v1/projects`. **2 free projects per user** across orgs; extra projects in paid orgs ≈ $10/month compute. Approval step: `create_database`. |
| Wait for provisioning | Auto after auth | Poll `GET /v1/projects/{ref}` until `ACTIVE_HEALTHY`. |
| Get API keys (publishable/anon + secret/service) | Auto after auth | Secret goes straight into Vercel env (server-only), never to the browser or Claude. |
| Apply versioned migrations | Auto after auth | `POST /v1/projects/{ref}/database/query`. The migration files live in the customer repo. |
| Auth config: site URL, redirect URLs, SMTP | Auto after auth | `PATCH /v1/projects/{ref}/config/auth` (`site_url`, `uri_allow_list`, `smtp_*` for Resend). |
| RLS policies | Auto after auth | Part of starter migrations; audited by `magic_check_database_security`. |
| Storage buckets | Auto after auth | Only when required. |
| Verify registration/login | Auto | End-to-end check against the deployed site (Stage 5). |
| Backups / PITR | Plan-dependent | Daily backups on paid plans; Free has none via API. Report honestly. |
| Rate limits | n/a | 120 req/min per endpoint per user, **shared across all users of our OAuth app**. Queue and back off. |
| "Scoped access" granular tokens | Provider approval | Private beta. |

### Resend (OAuth 2.1)

| Feature | Class | Notes |
|---|---|---|
| Connect account | Auto after auth | **Built (7b).** OAuth 2.1 + PKCE via Magic's own CIMD (`/api/magic/oauth/clients/resend.json`), or a pre-registered client. Access tokens last 15 min; refresh tokens last 60 days and rotate. `full_access` is required for everything except sending (verified 2026-12-12). |
| Register sending domain | Auto after auth | `POST /domains`. Free plan: 3 domains. |
| Retrieve DNS records | Auto after auth | From the domain object. |
| Add records (workflow C) | Auto after auth | Via Vercel DNS. Workflow B → Manual. |
| Verify SPF/DKIM | Auto after auth | `POST /domains/{id}/verify` + poll. |
| DMARC | Recommended | Magic recommends `p=none` and adds it on Vercel DNS only when the domain has no DMARC (additive, so no approval). Elsewhere it's shown as a recommended record. |
| Create sending-only API key | Auto after auth | `POST /api-keys` (`permission: sending_access`, `domain_id`: verified). Stored encrypted; pushed to Vercel env as sensitive. |
| Supabase custom SMTP | Auto after auth | `PATCH /v1/projects/{ref}/config/auth` with `smtp_host` smtp.resend.com, `smtp_port` "465" (a string in the OpenAPI), `smtp_user` resend, `smtp_pass` the key. Skipped if another SMTP host is set. |
| Send test email | Auto after auth | To the account owner only. Free plan: 100/day. |
| Requests | n/a | 10 req/s per team; `User-Agent` header required. |

### Stripe (optional; Stage 9)

Stripe was not researched in this pass. Before Stage 9: verify Stripe Connect
OAuth vs Stripe Apps, test-mode-first key handling, and webhook signing.

## Activation (what the operator must register)

See `lib/magic/providers/registry.ts` for the exact env var names. Each
integration reports `not_implemented` until its stage ships, then
`awaiting_app_registration` until its env is present.

| Provider | Registration | Callback |
|---|---|---|
| GitHub | GitHub App "Magic Setup" | `/api/magic/oauth/github/callback`, webhook `/api/magic/webhooks/github` |
| Vercel | Integrations Console, connectable account | `/api/magic/oauth/vercel/callback` |
| Supabase | Org Settings → OAuth Apps | `/api/magic/oauth/supabase/callback` |
| Resend | OAuth client (DCR/CIMD) | `/api/magic/oauth/resend/callback` |
| Claude connector | none (our MCP server is the OAuth AS; Claude uses CIMD or DCR) | Claude callback `https://claude.ai/api/mcp/auth_callback` |

---

# Appendix: research notes (verbatim, 2026-12-06)

These findings come from official docs read on 2026-12-06. Where the official sources were silent or contradicted each other, the item is marked **UNVERIFIED**. Endpoint paths come from the vendors' published OpenAPI specs where possible (Vercel `https://openapi.vercel.sh/`, Supabase `https://api.supabase.com/api/v1-json`).

---

### 0. Most architecture-relevant facts (TL;DR)

1. **Claude does not yet follow the newest MCP spec (2026-07-28).** Claude's docs say it follows the 2025-03-26, 2025-06-18 and 2025-11-25 *authorization* specs. It uses Streamable HTTP, and also supports the legacy HTTP+SSE transport. MCP 2026-07-28 removed sessions (`Mcp-Session-Id`), the GET stream and the `initialize` handshake, and it deprecated DCR. **Build the server to 2025-11-25 semantics (initialize plus optional sessions). Optionally also accept 2026-07-28 per-request metadata.**
2. **Claude callback:** `https://claude.ai/api/mcp/auth_callback`. Claude Code instead uses a loopback redirect (`http://localhost:<any>/callback`, `http://127.0.0.1:<any>/callback`) with its own CIMD. Claude uses CIMD only when AS metadata has **both** `client_id_metadata_document_supported: true` **and** `"none"` in `token_endpoint_auth_methods_supported`. Otherwise it falls back to DCR (`registration_endpoint`). In the custom-connector dialog a user can also enter their own client ID, plus a secret if one is needed. **To work with no setup, our AS should support CIMD and DCR.**
3. **Vercel third-party access options:**
   - **"Sign in with Vercel" API permissions:** granular, but still **private beta**.
   - **Connectable-account Integration:** works today. It gets a **Community** badge as soon as it is submitted and can be installed through `https://vercel.com/integrations/<slug>/new`. A Marketplace listing needs 500+ installs.
   - **Tokens:** new integrations must use **short-lived 1-hour tokens**, minted server-side with the `client_credentials` grant plus `installation_id`. There are **no refresh tokens**. Long-lived tokens are deprecated.
   - **Scopes:** coarse (project, deployment, domain, env vars and so on). Firewall and bulk-redirects are **not listed** among integration scopes. **UNVERIFIED** whether an integration token can call them.
4. **Vercel Hobby is "non-commercial personal use only".** A customer's business website on Hobby breaches the fair use guidelines, so commercial sites need Pro ($20 per developer seat per month). Hobby limits: 200 projects, 100 deployments per day, 50 domains per project.
5. **Vercel Git linking needs the Vercel GitHub App installed on the repo's owner, with access to that repo.** Our GitHub App cannot install it for the user. Installing it is a **manual browser step**, and an org owner must approve it for org repos. For personal repos, the user must be the repo **Owner**.
6. **GitHub repository creation:**
   - **New permission:** since 2026-10-13, a GitHub App can request **"Repository creation" (write)** instead of Administration (write). The app or user that creates a repo is automatically given access to it.
   - **Personal accounts:** creating a repo in a personal account through an **installation token is historically unsupported**. The docs now list `POST /user/repos` for installation tokens, but community reports say it fails, so treat it as **UNVERIFIED**. **Use a user-to-server token (UAT)**, which also works for `POST /repos/{template}/generate`.
   - **UAT lifetime:** 8 hours. The refresh token lasts 6 months and is single-use (rotating).
7. **Supabase:**
   - **OAuth:** OAuth apps are registered per org. PKCE is supported. Scopes are `projects:*`, `database:*`, `auth:*`, `secrets:*`, `organizations:read` and others. "Scoped access" is private beta.
   - **Rate limit:** **120 requests per minute per user, per project or org, per endpoint, shared across all users of one OAuth app.**
   - **Free plan:** **2 free projects per user**, counted across every org where the user is Owner or Admin; paused projects don't count. Free projects **pause after about 1 week of inactivity**.
   - **Billing:** each project in a paid org adds about $10 per month of compute (Micro). The $10 monthly compute credit covers only one project.
8. **Resend now has OAuth 2.1:**
   - **Flow:** PKCE is required. DCR is available at `/oauth/register`, and CIMD is supported.
   - **Scopes:** only `emails:send` and `full_access`.
   - **Tokens:** access tokens last 15 minutes. Refresh tokens last 60 days and rotate.
   - **Domains and API Keys APIs:** these probably need `full_access` (**UNVERIFIED**).
   - **Limits:** 10 requests per second per team. Free plan: 3 domains, 100 emails per day, 3,000 per month.
9. **DNS provider detection:** DoH NS lookups were checked live. For example, `nextjs.org` returns `ns1.vercel-dns.com` and `ns2.vercel-dns.com`. Vercel DNS record CRUD only takes effect when the domain uses these nameservers.

---

### 1. MCP remote server auth and transport

#### Spec versions
- The latest version is **2026-07-28**. Sources: https://modelcontextprotocol.io/specification/latest/basic/authorization and https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- Claude's client follows the **2025-03-26, 2025-06-18 and 2025-11-25** authorization specs (https://claude.com/docs/connectors/building/index.md). Claude's docs say nothing about 2026-07-28 support, so **UNVERIFIED / assume not yet**.

#### Streamable HTTP in 2026-07-28 (latest)
- The server exposes a single MCP endpoint that accepts POST. Each JSON-RPC message is its own POST.
- The client sends `Accept: application/json, text/event-stream`. The server replies with a single JSON object or a request-scoped SSE stream.
- Notifications get `202` with no body.
- **Removed in 2026-07-28:**
  - The GET stream endpoint.
  - The `Mcp-Session-Id` header (a server ignores it and answers GET or DELETE with 405).
  - `Last-Event-ID` resumability.
  - Server-to-client requests. Sampling, elicitation and roots now use the MRTR pattern (`InputRequiredResult`), and long-lived notifications come through `subscriptions/listen`.
- **Required request headers:**
  - `MCP-Protocol-Version` (must match `_meta.io.modelcontextprotocol/protocolVersion`).
  - `Mcp-Method`.
  - `Mcp-Name` (for tools/call, resources/read and prompts/get).
  - A mismatch or a missing header gets `400` with JSON-RPC error `-32020 HeaderMismatch`.
- The server **MUST** validate `Origin` and return 403 when it is invalid.
- Backward compatibility: a client falls back to `initialize` (the 2025-xx era) when it gets a 400 that is not a recognised modern JSON-RPC error.
- **2025-11-25 Streamable HTTP**, which is what Claude speaks: an `initialize` handshake, an optional `Mcp-Session-Id`, an optional GET SSE stream, server requests on SSE allowed, and resumable streams. HTTP+SSE (2024-11-05) is deprecated, but Claude still supports it.

#### OAuth 2.1 requirements (2026-07-28 authorization spec)
- The AS MUST implement OAuth 2.1 (draft-13) for confidential and public clients.
- **PRM (RFC 9728)** is mandatory for MCP servers, and its `authorization_servers` field must list at least one AS. Discovery works two ways:
  - (a) `WWW-Authenticate: Bearer resource_metadata="…"` on a 401, or
  - (b) a well-known path. The path-inserted form comes first, for example `https://example.com/.well-known/oauth-protected-resource/public/mcp`; the root form `https://example.com/.well-known/oauth-protected-resource` comes second.
- **AS metadata discovery:** RFC 8414 or OIDC Discovery. Clients try these in order:
  - For an issuer with a path: `/.well-known/oauth-authorization-server/<path>`, then `/.well-known/openid-configuration/<path>`, then `<path>/.well-known/openid-configuration`.
  - For an issuer without a path: `/.well-known/oauth-authorization-server`, then `/.well-known/openid-configuration`.
  - The `issuer` in the document must equal the issuer used to build the URL.
- **Client registration priority:**
  1. Pre-registered client.
  2. **CIMD** (SHOULD). The `client_id` is an HTTPS URL with a path. The AS advertises `client_id_metadata_document_supported: true`, fetches and validates the document, matches `redirect_uris`, and caches it.
  3. **DCR (RFC 7591)**: MAY, and **deprecated as of 2026-07-28**. It remains for at least 12 months.
  4. Ask the user to enter client details.
- **PKCE S256** is required. Claude always sends `code_challenge_method=S256`, and the AS should advertise `code_challenge_methods_supported: ["S256"]`.
- **Resource indicators (RFC 8707):** the client MUST send `resource=<canonical MCP URI>` on both the authorization and token requests.
- **Audience validation:** the server MUST check that the token was issued for it. It MUST NOT accept or pass through other tokens (no token passthrough). Invalid or expired tokens get 401; insufficient scope gets 403 with `error="insufficient_scope"`, `scope` and `resource_metadata` for step-up.
- **RFC 9207 `iss`:** the AS SHOULD return `iss` in authorization responses and advertise `authorization_response_iss_parameter_supported`.
- **Scopes:** the server SHOULD put `scope` in the 401 `WWW-Authenticate`. Otherwise clients use PRM `scopes_supported`. Clients may add `offline_access` when the AS lists it.
- Tokens must never appear in a query string.
- Sources:
  - https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery
  - https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration

#### Claude custom connectors
Sources: https://claude.com/docs/connectors/building/authentication.md and https://claude.com/docs/connectors/custom/add-unlisted.md
- **Callback URLs:**
  - Hosted apps (claude.ai web, Desktop, mobile, Cowork): `https://claude.ai/api/mcp/auth_callback`.
  - Claude Code: a loopback redirect on any port, `http://localhost/callback` and `http://127.0.0.1/callback`, declared in its CIMD at `https://claude.ai/oauth/claude-code-client-metadata`. Match these port-agnostically.
  - A future `https://claude.com/api/mcp/auth_callback` was mentioned only in search snippets: **UNVERIFIED**. Allowlisting both is cheap.
- **Registration options in the custom connector dialog:**
  - "Claude's OAuth client (CIMD)": the recommended option.
  - "Automatic registration (DCR)".
  - "Your own OAuth client": the user enters a client ID, and optionally a secret.
  - DCR is **not** required, but without CIMD or DCR every user must register a client manually. CIMD is selected only when the AS lists both `client_id_metadata_document_supported: true` and `none` in `token_endpoint_auth_methods_supported`. With `private_key_jwt` listed, Claude can use a `/confidential_client` CIMD.
- **Other auth modes:** static request headers (API key; up to 4 headers; custom header names need Anthropic approval) and no auth. Machine-to-machine `client_credentials` is not supported.
- **Discovery requirements:**
  - A **401** is required to start sign-in. Claude ignores `WWW-Authenticate` on a 200.
  - The PRM `resource` must exactly equal the URL the user entered.
  - Claude uses only the **first** `authorization_servers` entry.
  - The AS must be reachable from Anthropic's egress range, `160.79.104.0/21`.
- **Token endpoint:**
  - It must accept `application/x-www-form-urlencoded`.
  - It must return `invalid_grant` when a refresh token is dead.
  - Refresh tokens for public clients should rotate.
  - Claude refreshes reactively on a 401, and proactively up to 5 minutes before expiry.
  - Time limits: 10 seconds for discovery, registration and token endpoints; 30 seconds for refresh.
- **Limits:** about 150,000 characters per tool result on claude.ai and Desktop, and a 240-second tool-call timeout.
- **Not supported:** resource subscriptions and sampling. Tools must declare `readOnlyHint` and `destructiveHint`.
- **Plans:** custom connectors by URL work on Free, Pro, Max, Ultra, Team and Enterprise.
  - The Free plan allows **one** custom connector.
  - On Team and Enterprise, an Owner adds the connector for the org (or, on Enterprise, a custom role that can manage libraries), and members then connect individually.
  - Auth settings cannot be edited after adding: the connector must be removed and added again.

---

### 2. GitHub

#### Auth methods
- **GitHub App user-to-server token (UAT):** recommended for acting as the user.
- **GitHub App installation access token (IAT):** acts as the app.
- **OAuth App:** classic scopes. The `repo` scope gives full private-repo access, which is very broad.
- **Fine-grained PAT:** manual.

#### Repository creation permissions
Sources: https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps (and the endpoints-available pages for UAT and IAT)

| Endpoint | Permission (any one is enough) | Tokens |
|---|---|---|
| `POST /user/repos` | Administration (write) **or** Repository creation (write) | UAT, IAT (as listed) |
| `POST /orgs/{org}/repos` | Administration (write) or Repository creation (write) | UAT, IAT |
| `POST /repos/{template_owner}/{template_repo}/generate` | Administration (write) / Contents (read) / Repository creation (write) | UAT, IAT |
| `PUT /repos/{owner}/{repo}/contents/{path}` | Contents (write); Workflows (write) needed if the path is under `.github/workflows` | UAT, IAT |
| `POST /repos/{owner}/{repo}/hooks` | Webhooks (write) | UAT, IAT |

- **Classic OAuth scopes:** `repo` for private repos and `public_repo` for public ones. For templates, the user must be able to read the template repo; it is easiest if the template is public. Source: https://docs.github.com/en/rest/repos/repos
- **Repository creation permission:** added on 2026-10-13 (https://github.blog/changelog/2026-10-13-github-app-improvements-for-least-privilege-and-management). It is narrower than Administration, which also allows deleting and transferring repos.
  - The creator, whether app or user, is automatically given access to the new repo.
  - An org admin must still install the app, and repository creation is one of the permission sets that need org owner approval.
  - The changelog does not say whether it covers **personal-account** creation with IAT: **UNVERIFIED**. Community threads (#116331, #171040, #172926) report that IAT cannot create repos in personal accounts.
  - **Recommendation:** use a UAT for personal accounts, which acts as the user.
- **UAT scope rule:** a UAT is limited to the intersection of the user's access and the app's installation. Whether the app must already be installed on the user's personal account for a UAT to call `POST /user/repos` is **UNVERIFIED**. Test it; to be safe, prompt the user to install the app on their account during onboarding.

#### Token expiry and refresh
Source: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens
- **UAT:** 8 hours (`expires_in` 28800).
- **Refresh token:** 6 months (`refresh_token_expires_in` 15897600).
- **Refreshing:** `POST https://github.com/login/oauth/access_token` with `grant_type=refresh_token`, `client_id` and `client_secret`.
- Refresh tokens rotate: the old refresh token and the old access token die on use. The October 2026 changelog also added `offline_access` support for GitHub Apps.
- **IAT:** 1 hour, minted with the app JWT. The 1-hour figure is not re-read in this session.

#### Rate limits
Source: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- **UAT:** 5,000 per hour, shared with the user's other tokens and apps. It is 15,000 if the app is owned by an Enterprise Cloud org.
- **IAT:** 5,000 per hour base, plus 50 per repo above 20 repos and 50 per user above 20 users, capped at 12,500. Enterprise Cloud: 15,000.
- **Secondary limits:** at most 100 concurrent requests, and **80 content-creating requests per minute and 500 per hour**, which matters when pushing many files. Prefer a template generate call or the Git Data API (a single tree plus commit) over many contents PUTs.

#### Webhooks
- GitHub App webhooks are configured at the app level, for example `installation`, `installation_repositories`, `push` and `repository`. The event list is not re-verified in this session.
- Signature: `X-Hub-Signature-256: sha256=<HMAC-SHA256(secret, raw body)>`; delivery id in `X-GitHub-Delivery`. Implemented in Stage 3.

#### As implemented in Stage 3 (re-checked 2026-12-07)
- User authorisation: `/login/oauth/authorize` accepts `code_challenge` + `code_challenge_method=S256`; the exchange sends `code_verifier`. Token responses arrive as HTTP 200 with an `error` field on failure.
- With "Expire user authorization tokens" on: access tokens last 8 h, refresh tokens 6 months, and using a refresh token invalidates it and the old access token (so Magic refreshes single-flight).
- `GET /user/installations` lists installations of *this* app the user can access; Magic also filters by `app_slug`.
- Revocation: `DELETE /applications/{client_id}/token` with Basic client auth.
- `auto_init: true` gives the new repo a first commit, so the Git Data API (tree → commit → `PATCH` ref, `force: false`) can add the starter as **one** commit. That's 3 writes instead of one per file (secondary limit: 80 content writes/min).
- The install flow's `state` passthrough is not documented, so Magic never relies on it.
- Permission for creating repos: GitHub's "permissions required for GitHub Apps" page lists `POST /user/repos` and `POST /orgs/{org}/repos` under both **Administration (write)** and **Repository creation (write)**. Magic asks for Repository creation and falls back to Administration only if GitHub doesn't offer it. To be confirmed on the first real install.

#### Approval and manual steps
- The user authorises the app.
- For an org, an org owner must approve the installation.
- **The Vercel GitHub App is a separate app the user must install** (see Vercel below).

---

### 3. Vercel

#### Ways a third party gets access
1. **Connectable-account Integration (Integrations Console):** usable today. Sources: https://vercel.com/docs/integrations/create-integration, https://vercel.com/docs/integrations/create-integration/vercel-api-integrations and https://vercel.com/docs/integrations/create-integration/short-lived-access-tokens
   - **Install:** the user goes to `https://vercel.com/integrations/<slug>/new` and picks their personal account or a team.
   - **Redirect:** the redirect URL receives `code`, `teamId` (null for personal), `configurationId` (`icfg_…`), `next`, `state` and `source`.
   - **Exchange:** exchange the `code` once, within 30 minutes, at `POST https://api.vercel.com/v2/oauth/access_token` (form-encoded, with client ID, secret, code and redirect URI). Store the **`installation_id`**.
   - **Tokens:** do **not** keep the returned token. Mint **short-lived tokens of 1 hour** with `grant_type=client_credentials&installation_id=icfg_…` and HTTP Basic auth using the client ID and secret.
   - There are **no refresh tokens**. New integrations always issue short-lived tokens.
   - The token endpoint can return 429 `rate_limit_exceeded`, so cache tokens per installation.
   - For a team install, add `?teamId=` to every API call.
   - **Listing:** after the create form is submitted, the integration gets a "Community" badge and can be installed through a link or Deploy Button. The public Marketplace listing needs **500+ active installs** and a review (integrations@vercel.com). The integration requires an EULA, privacy policy, logo and feature media, and accepting the Marketplace Agreement.
   - **Scopes** (None, Read or Read/Write): `integration-configuration`, `deployment`, `deployment-check`, `edge-config`, `project`, `project-env-vars` (integration-owned env vars only), `global-project-env-vars` (all env vars), `team`, `user`, `drains`, `domain`, `billing` (Pro and Enterprise only).
     - Updating a project's domain needs write on both `project` and `domain`.
     - Adding or upgrading scopes later needs every installed user to confirm again (webhook `integration-configuration.scope-change-confirmed`).
     - The user chooses project access at install time (all projects or specific ones). This was not re-quoted in this session: **UNVERIFIED**.
   - **Webhooks:** `deployment.created`, `.error`, `.canceled`, `.succeeded`, `.ready`, `project.created`, `project.removed`, `domain.created`, and `integration-configuration.removed`, `.permission-upgraded`, `.scope-change-confirmed`, `.transferred`.
   - **Disabled configurations:** if the integration owner leaves the team, the configuration is disabled. API calls then return 403 `integration_configuration_disabled`.
2. **"Sign in with Vercel"** (OAuth 2.0 + OIDC). Sources: https://vercel.com/docs/sign-in-with-vercel/scopes-and-permissions and https://vercel.com/docs/sign-in-with-vercel/tokens
   - **Scopes:** `openid`, `profile`, `email`, `offline_access`.
   - **Tokens:** the access token lasts 1 hour (`vca_…`). The refresh token lasts 30 days, is single-use and rotates (`vcr_…`).
   - **API permissions are in private beta.** They are granular, with team permissions such as Domains, Team Firewall, Webhooks, All Environment Variables, Billing, Team, and Integration Configurations, and project permissions such as Projects, Deployments, Domain Registrar, Firewall, Production and Non-Production Environment Variables, and Project Protection Bypass. Without beta access, the token can't reach team or project APIs (a community report shows `/v2/teams` returning 403).
   - **Recommendation:** use the Integration path now, and apply for the beta.

#### Endpoints
From `https://openapi.vercel.sh/`. All accept `?teamId=`.

- **Projects:**
  - `POST /v11/projects`: body takes `name`, `framework`, `rootDirectory`, `environmentVariables[]`, and `gitRepository: {type: "github", repo: "owner/name"}`.
  - `PATCH /v9/projects/{idOrName}`; `GET /v10/projects`; `DELETE /v9/projects/{idOrName}`.
  - Pause or unpause: `POST /v1/projects/{projectId}/pause` and `/unpause`.
- **Environment variables:**
  - `POST /v10/projects/{idOrName}/env` (one or many; `?upsert=true` is a known option but was not re-verified).
  - `GET /v10/projects/{idOrName}/env`; `PATCH /v9/projects/{idOrName}/env/{id}`; `DELETE /v9/projects/{idOrName}/env/{id}`; `DELETE /v1/projects/{idOrName}/env` (batch delete).
  - Decrypt a value: `GET /v1/projects/{idOrName}/env/{id}`.
- **Deployments:**
  - `POST /v13/deployments`: `gitSource` is `{type:"github", repoId, ref, sha?}` or `{type:"github", org, repo, ref}`; or upload `files` with `POST /v2/files`; or redeploy with `deploymentId`. Pass `target: "production"` for production.
  - `GET /v13/deployments/{idOrUrl}`; `GET /v7/deployments`; `DELETE /v13/deployments/{id}`; cancel with `PATCH /v12/deployments/{id}/cancel`.
  - State moves QUEUED → INITIALIZING → BUILDING → READY or ERROR.
- **Build events and logs:** `GET /v3/deployments/{idOrUrl}/events` (the integration doc lists `/v2/…/events`). Runtime logs: `GET /v1/projects/{projectId}/deployments/{deploymentId}/runtime-logs`.
- **Rollback and promote:** `POST /v1/projects/{projectId}/rollback/{deploymentId}` and `POST /v10/projects/{projectId}/promote/{deploymentId}`. Promote status: `GET /v1/projects/{projectId}/promote/aliases`.
- **Project domains:**
  - Add: `POST /v10/projects/{idOrName}/domains` with body `name`, `gitBranch`, `customEnvironmentId`, **`redirect`**, **`redirectStatusCode`**. These fields are how a www→apex redirect is set.
  - `PATCH /v9/projects/{idOrName}/domains/{domain}`; `DELETE` on the same path; `GET /v9/projects/{idOrName}/domains`.
  - Verify: `POST /v9/projects/{idOrName}/domains/{domain}/verify`, needed when the domain is used by another account and requires a TXT verification.
  - Move: `POST /v1/projects/{idOrName}/domains/{domain}/move`.
- **Domain configuration:** `GET /v6/domains/{domain}/config` returns `configuredBy` (A, CNAME, http, dns-01 or null), `misconfigured`, `recommendedCNAME[]` and `recommendedIPv4[]`. Use these values instead of hard-coding 76.76.21.21 or `cname.vercel-dns.com`.
- **Account domains:** `POST /v7/domains` (add existing), `GET /v5/domains`, `GET /v5/domains/{domain}`, `PATCH /v3/domains/{domain}`, `DELETE /v6/domains/{domain}`, `GET /v9/domains/{domain}/verification`.
- **Registrar:**
  - Lookups: `GET /v1/registrar/domains/{domain}/availability`, `GET /v1/registrar/domains/{domain}/price`, `POST /v1/registrar/domains/search`, `GET /v1/registrar/domains/{domain}/contact-info/schema`.
  - Purchase and management: `POST /v1/registrar/domains/{domain}/buy`, `POST /v1/registrar/domains/buy` (bulk), `GET /v1/registrar/orders/{orderId}`, `POST /v1/registrar/domains/{domain}/transfer`, `POST /v1/registrar/domains/{domain}/renew`, `PATCH /v1/registrar/domains/{domain}/auto-renew`, `PATCH /v1/registrar/domains/{domain}/nameservers`, `GET /v1/registrar/domains/{domain}/contact-verification`.
  - Buying charges the customer's Vercel payment method. Payment behaviour on Hobby is **UNVERIFIED**.
- **DNS records:** `GET /v5/domains/{domain}/records`, `POST /v2/domains/{domain}/records`, `PATCH /v1/domains/records/{recordId}`, `DELETE /v2/domains/{domain}/records/{recordId}`, and `PUT /domains/{domain}/records` (replace all; undocumented summary). Records only take effect when the domain uses `ns1.vercel-dns.com` and `ns2.vercel-dns.com` (https://vercel.com/docs/domains/managing-nameservers).
- **Redirects:**
  - The project-domain `redirect` field (above).
  - Bulk redirects: `GET`, `PUT` (stage), `PATCH` and `DELETE` on `/v1/bulk-redirects`; `POST /v1/bulk-redirects/versions` (promote).
  - Project routes: `/v1/projects/{projectId}/routes` (GET, PUT, POST, DELETE), `/routes/versions`.
  - Or ship `redirects` in `vercel.json` in the repo, which is the simplest option.
- **Firewall:** `GET`, `PUT` and `PATCH` on `/v1/security/firewall/config` (with `?projectId=`); `POST /v1/security/firewall/config/{configVersion}/activate`; `/v1/security/firewall/bypass`. Hobby allows 3 custom WAF rules and 10 IP blocks; Pro allows 40 of each. Firewall is **not** in the integration scope list, so **UNVERIFIED** for integration tokens. It is available in the Sign in with Vercel beta permissions.

#### As implemented in Stage 4 (re-checked 2026-12-12)
- Install redirect (external flow): `code`, `configurationId`, `teamId` (team only), `next`, `state`, `source`. The marketplace flow has **no** `state`, so Magic doesn't bind those installs.
- Code: exchange once within 30 minutes at `POST /v2/oauth/access_token`; keep `installation_id`/`team_id`, not the token.
- Short-lived tokens: same endpoint, `grant_type=client_credentials`, `installation_id`, **HTTP Basic** client auth (don't also send the secret in the body). 1 hour, no refresh tokens.
- Team installs: `teamId` query parameter on every call.
- Webhooks: `x-vercel-signature` = HMAC-SHA1 of the raw body with the client secret. Envelope `id`, `type`, `createdAt`, `payload`, `region`; ids at `payload.team.id`, `payload.configuration.id`, `payload.project.id`, `payload.deployment.id`.
- `POST /v11/projects`: `name` required; `framework: "nextjs"`; `gitRepository {type: "github", repo}`; env vars may be passed at creation.
- `POST /v13/deployments`: `name` required, `project` overrides it; `gitSource {type: "github", repoId, ref}`; `target: "production"` (omitted = preview). `readyState`: QUEUED, INITIALIZING, BLOCKED, BUILDING, READY, ERROR, CANCELED.
- Not stated in the docs: the error code when the Vercel GitHub app is missing, and whether a Git-linked project create starts a deployment.

#### What needs the Vercel GitHub App
Source: https://vercel.com/docs/git/vercel-for-github
- Linking a project to a GitHub repo (`gitRepository` on create, or a git connection), building deployments from `gitSource`, and automatic deploys on push all go through the **Vercel GitHub App**. It must be installed on the repo owner (user or org) with access to the repo. If "Only select repositories" was chosen, new repos must be added.
- For **personal repos**, the user must be the repo **Owner**. For org repos, the user must be an org Owner, or a Member with write access; outside collaborators can't link. An org installation needs owner approval.
- **Alternative with no GitHub App:** upload files directly (`POST /v2/files` plus `POST /v13/deployments` with `files`), or deploy from GitHub Actions with `vercel deploy --prebuilt`. Either way, there is no automatic deploy on push.
- **Our-side constraint:** our GitHub App cannot install Vercel's app for the user. This is a manual step; deep-link the user to install it.

#### Rate limits
Source: https://vercel.com/docs/limits

| Operation | Limit |
|---|---|
| Deployments per day | Hobby 100 / Pro 6,000 |
| Deployments per hour | Hobby 100 / Pro 450 |
| Deployments per 5 minutes | Hobby 60 / Pro 120 |
| Environment variable create / patch | 120 per minute each |
| Environment variable delete | 60 per minute |
| Domains created | 120 per hour |
| Domain updates | 60 per minute |
| Domain config reads | 500 per minute |
| DNS record create / update | 50 per minute each |
| DNS record list | 50 per minute per domain |
| Project domain create / update / remove | 100 per minute |
| Project domain verify | 100 per minute |
| Bulk-redirect mutations | 30 per minute |
| Route mutations | 60 per minute |
| Production deployment (promote) | 500 per minute |

Response headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on a 429.

#### Hobby plan
Sources: https://vercel.com/docs/plans/hobby and https://vercel.com/docs/limits/fair-use-guidelines
- **Commercial use:** **non-commercial personal use only.** All commercial use requires Pro or Enterprise, per the fair use guidelines and pricing page. The exact definition of commercial is not given.
- **Limits:**

  | Item | Hobby | Pro |
  |---|---|---|
  | Projects | 200 | Unlimited |
  | Deployments per day | 100 | 6,000 |
  | Domains per project | 50 | Unlimited |
  | Runtime logs | 1 hour | 1 day |
  | Drains | Not available | Available |
  | Team collaboration | No | Yes |

- **Exceeding usage:** a Hobby team can be paused, often for 30 days.
- **Pro pricing:** $20 per developer seat per month. A paid Pro team gets a free first-year domain.
- **Billing scope:** integration `billing` scope is Pro and Enterprise only.

---

### 4. Supabase Management API

> **Re-verified 2026-12-12 for Stage 5** (supabase.com/docs: OAuth integration
> guide; API reference pages for create project, api-keys, migrations,
> read-only query, auth config, organization, token, revoke; billing). Changes
> from the Stage 1 notes below:
> * Token endpoint client auth: the guide says HTTP Basic, the API reference
>   lists body fields. **Disagreement**; Magic sends Basic, retries with body
>   credentials on `invalid_client`.
> * Access token lifetime: still **UNVERIFIED** (the reference example value
>   is a placeholder). Refresh rotation: **not stated**.
> * Revoke: `POST /v1/oauth/revoke` {client_id, client_secret, refresh_token}
>   → 204, marked experimental.
> * `POST /v1/projects`: `region` is now **deprecated** in favour of
>   `region_selection` (shape not rendered in the docs). Responses: 201, 401,
>   402, 403, 429. The database password can't be retrieved later.
> * API keys: `?reveal=true` is needed to get key values; types are
>   `publishable`, `secret`, `legacy`. Publishable keys are browser-safe
>   (RLS-limited); secret keys are backend-only. Legacy anon/service_role keys
>   are being deprecated in early 2027.
> * Read-only query is Beta; entity references must be schema-qualified.
> * `uri_allow_list` is a string; its separator isn't documented.
> * Organization plan: `GET /v1/organizations/{slug}` → `plan` in
>   free/pro/team/enterprise/platform.

#### Auth
Sources: https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration and https://supabase.com/docs/reference/api/introduction
- **OAuth app registration:** in Org settings, OAuth Apps, "Publish OAuth app". The app belongs to an org. A review or approval requirement is not stated.
- **Endpoints:** authorize at `https://api.supabase.com/v1/oauth/authorize`; token at `POST https://api.supabase.com/v1/oauth/token`.
- **PKCE:** S256 is supported and recommended.
- **Org selection:** `organization_slug` or `project_ref` can pre-select the org. The grant appears to be organization-based (`project_refs: null` means all projects in the org).
- **Access token lifetime:** **UNVERIFIED**. The sample response shows `expires_in: 86400`; the docs only say tokens are "short-lived".
- **Refresh:** refresh at the token endpoint. Rotation is likely; always store the new refresh token. A 401 or a failed refresh means the grant was revoked, so reconnect.
- **Scopes** (from OpenAPI `x-oauth-scope`): `analytics:read`, `auth:read|write`, `database:read|write`, `domains:read|write`, `edge_functions:read|write`, `environment:read|write`, `organizations:read`, `projects:read|write`, `rest:read|write`, `secrets:read|write`, `storage:read`.
  - Scopes are set on the app, and the `scope` request parameter is deprecated.
  - Changing scopes requires users to authorise again.
  - "Scoped access" is a **private beta** setting; open a support ticket if it is missing.
  - With member permissions, a member can approve only if their role covers every requested scope.
- **Alternative:** a scoped PAT, entered manually by the user.

#### Endpoints
From `https://api.supabase.com/api/v1-json`.
- **Organizations:** `GET /v1/organizations` (`organizations:read`); `GET /v1/organizations/{slug}`; `GET /v1/organizations/{slug}/projects`; `GET /v1/organizations/{slug}/entitlements`.
- **Regions:** `GET /v1/projects/available-regions`.
- **Create project:** `POST /v1/projects` (`projects:write`).
  - Required: `name`, `organization_slug`, `db_pass`.
  - Optional:
    - Location and size: `region` (us-east-1/2, us-west-1/2, ap-east-1, ap-southeast-1/2, ap-northeast-1/2, eu-west-1/2/3) or `region_selection`; `desired_instance_size` (defaults to smallest).
    - Initial setup: `db_sql` (initial SQL, at most 1 KiB); `auth_site_url`.
    - Data API: `data_api_exposed_schemas`, `data_api_use_api_schema`, `data_api_revoke_default_privileges`.
    - GitHub link: `github_installation_id`, `github_repository_id` ("must first grant access on the Dashboard").
  - The `plan` field is **ignored**; plan is set at the org level.
- **Poll status:** `GET /v1/projects/{ref}`. `status` is one of `COMING_UP`, `ACTIVE_HEALTHY`, `INIT_FAILED`, `INACTIVE` (paused), and others. Health: `GET /v1/projects/{ref}/health`.
- **API keys:** `GET /v1/projects/{ref}/api-keys` (`secrets:read`); `POST`, `PATCH` and `DELETE` (`secrets:write`). Legacy anon and service_role keys: `GET` or `PUT` `/v1/projects/{ref}/api-keys/legacy` (to be removed).
- **SQL:** `POST /v1/projects/{ref}/database/query` (`database:write`) and `POST …/database/query/read-only` (`database:read`).
- **Migrations:** `POST /v1/projects/{ref}/database/migrations` (apply; 120 requests per 3 minutes), `PUT` (upsert without applying), `GET`, and `DELETE` (rollback).
- **Auth config:** `GET` and `PATCH` `/v1/projects/{ref}/config/auth` (`auth:read` / `auth:write`). It has 236 fields, including `site_url`, `uri_allow_list`, `disable_signup`, `mailer_autoconfirm`, `external_email_enabled`, `smtp_host`, `smtp_port`, `smtp_user`, `smtp_pass`, `smtp_admin_email`, `smtp_sender_name`, `smtp_max_frequency` and `rate_limit_email_sent`. This lets us plug Resend SMTP into Supabase Auth.
- **Project lifecycle:** pause with `POST /v1/projects/{ref}/pause`; restore with `POST /v1/projects/{ref}/restore`; delete with `DELETE /v1/projects/{ref}`.

#### Rate limits
- **120 requests per minute per user, per project or org, per endpoint.** Requests without a project or org count against the user.
- **OAuth app limits are shared by everyone using the app.**
- Stricter limits: 30 per minute for logs and usage, 10 per minute for custom hostname operations.
- Headers: `X-RateLimit-*`.

#### Free tier and billing
Sources: https://supabase.com/docs/guides/platform/billing-on-supabase, https://supabase.com/docs/guides/platform/manage-your-usage/compute and https://supabase.com/docs/guides/platform/free-project-pausing
- **Two free projects**, counted across all orgs where the user is Owner or Admin; paused projects don't count. Creation fails beyond that. The exact error code was not verified.
- Free projects **pause after about 1 week of low activity**, with an email warning about a week before. They can be restored for up to 1 year (older docs said 90 days). Paid projects don't pause.
- **Paid orgs:** each project is billed for compute. Micro costs about $10 per month ($0.01344 per hour). The plan includes $10 per month of compute credit **once per org**, so each extra project adds roughly $10 per month or more. Billing is per organization.
- **Manual steps:** the user picks or authorises an org. Linking a GitHub repo needs Dashboard access first. Upgrading a plan is a manual step.

---

### 5. Resend

#### Auth
Sources: https://resend.com/docs/guides/building-a-resend-oauth-client.md and https://resend.com/changelog/oauth-support
- **OAuth 2.1 now exists.**
  - Endpoints: `GET /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke`, `POST /oauth/register` (DCR), all on `https://api.resend.com`; the consent screen is in the Resend dashboard.
  - CIMD is supported (an HTTPS `client_id`).
  - **PKCE is required** for every client.
  - Remote third-party apps should "pre-register" by calling `POST /oauth/register` manually; there is no client-management UI yet.
  - There is no verification or review of apps yet, so the consent screen shows the CIMD host.
- **Scopes:**
  - `emails:send` covers send routes only.
  - `full_access` is required for every other route, including Domains and API Keys (verified 2026-12-12).
  - If `scope` is omitted, both scopes are granted.
- **Token lifetimes:**
  - Access tokens: `expires_in` 900 (**15 minutes**) in the example.
  - Refresh tokens rotate on every use, and each new one has a **60-day** lifetime.
- **Team selection during consent:** not documented, **UNVERIFIED**. Users can revoke access in Team settings.
- **Alternative:** the user pastes an API key.

#### Endpoints
- **Domains:**
  - `POST /domains`: `name`, `region` (us-east-1, eu-west-1, sa-east-1, ap-northeast-1), custom return path (defaults to `send`), open and click tracking, `tracking_subdomain`, `tls`, `capabilities{sending,receiving}`.
  - The response includes `records[]` with `record`, `name`, `type`, `ttl`, `status`, `value` and `priority`: DKIM TXT, SPF MX and TXT on `send.`, and an optional tracking CNAME.
  - `POST /domains/{domain_id}/verify` starts asynchronous verification and emits `domain.updated` webhooks.
  - `GET /domains/{domain_id}` fetches a domain with its records and statuses (verified 2026-12-12). `GET /domains` lists them.
- **API keys:** `POST /api-keys` with `name` (at most 50 characters) and `permission` of `full_access` or `sending_access`. A `sending_access` key can be restricted to one domain with `domain_id` (verified 2026-12-12). The response is `{id, token}`; whether the token is shown only once is **UNVERIFIED**, so store it immediately.
- **Every request needs a `User-Agent`**, or it gets a 403.

#### Rate limits and free tier
Sources: https://resend.com/docs/api-reference/introduction and https://resend.com/pricing
- **Rate limit:** 10 requests per second per team, shared by all keys. It is the same on every plan and can be raised on request.
- **Free plan:** 3,000 emails per month, **100 per day**, **3 domains**, 30-day retention.
- **Pro plan:** $20 per month for 50,000 emails and 10 domains.
- **Manual steps:** DNS records must be added at the DNS host. We can automate this when the domain is on Vercel DNS, using Vercel DNS records CRUD.

---

### 6. Detecting the current DNS provider

- Query NS with DNS-over-HTTPS:
  - `GET https://cloudflare-dns.com/dns-query?name=<apex>&type=NS` with `accept: application/dns-json`, or
  - `GET https://dns.google/resolve?name=<apex>&type=NS`.
- Verified live: `vercel.com` and `nextjs.org` both return `ns1.vercel-dns.com.` and `ns2.vercel-dns.com.`. Normalise the trailing dot and case.
- Vercel's docs list the same two nameservers (https://vercel.com/docs/domains/managing-nameservers). Nameserver changes can take up to 48 hours.
- **Decision rule:**
  - NS are Vercel's: manage records through the Vercel DNS API.
  - Otherwise: call `GET /v6/domains/{domain}/config` for the `recommendedIPv4` and `recommendedCNAME` values, and show the user the exact records to add (for Vercel and Resend), or offer to switch nameservers.
  - Query the apex (registrable domain), not a subdomain. Use the Public Suffix List to find it.
- Vercel-registered domains can have their nameservers changed with `PATCH /v1/registrar/domains/{domain}/nameservers`.

---

### 7. Stripe (optional)
Not researched in this pass.
