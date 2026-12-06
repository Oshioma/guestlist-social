# Magic Setup: progress

Legend: ✅ working and verified · 🧪 verified by automated/mocked tests only ·
⏳ built, awaiting credentials/registration/deploy · ⬜ not started

## Stage 1: Foundation (PR #435)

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

## Stage 2: MCP server + OAuth (this PR, stacked on Stage 1)

| Item | Status | Notes |
|---|---|---|
| Schema (`20261207_magic_mcp_oauth.sql`): clients, grants, auth codes, tokens | 🧪 | Applies + replays on local Postgres; `mcp_oauth_rls.sql` proves clients/codes/tokens are invisible to `anon`/`authenticated`, a user sees only their own grants and can't write them, purge works, account deletion cascades. Assertions fail when a leaky policy or grant is injected. **Not applied to production.** |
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

## Next: Stage 3 (GitHub)
