# Magic Setup: progress

Legend: ✅ working and verified · 🧪 verified by automated/mocked tests only ·
⏳ built, awaiting credentials/registration/deploy · ⬜ not started

## Stage 1: Foundation (this PR)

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
| MCP server | ⬜ | Stage 2; catalogue in place, the Claude page says "switching on soon" |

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

## Next: Stage 2 (MCP server)
