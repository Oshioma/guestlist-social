# Magic Setup: build plan

Stack (simplified, see ARCHITECTURE §5): **GitHub · Vercel (hosting + domains +
DNS) · Supabase · Resend**, with **Stripe optional**. Cloudflare is not
implemented; the DNS adapter boundary keeps it addable later.

Each stage: inspect code → re-verify provider docs → implement → migrate safely
→ `npx tsc --noEmit` → tests (`npm run test:magic`, `npm run test:magic:db`) →
`npm run build` → check the UX in a browser → update PROGRESS.md. One stage = one
PR. **No integration is marked complete until verified against a real authorised
account.**

| # | Stage | Scope | Operator prerequisites |
|---|---|---|---|
| 1 | **Foundation** | Audit, architecture, schema + RLS, landing page, Magic auth, dashboard, onboarding (shared state), project pages, docs, unit + RLS tests | Apply migration; set `MAGIC_SIGNUP_ENABLED`, `MAGIC_ENCRYPTION_KEY`; add yourself to `magic_platform_admins` |
| 2 | **MCP server** | `/api/magic/mcp` (Streamable HTTP, 2025-11-25), OAuth 2.1 AS (PKCE S256, DCR; CIMD deferred; RFC 9728/8414/8707/7009), consent screen, connected-apps revoke, token tables, onboarding/project tools, connection test on `/magic/claude` | none (Claude needs no registration) |
| 3 | **GitHub** | GitHub App, user tokens + refresh, OAuth state/PKCE, private repo creation, starter push (single tree commit), docs files, existing repos, webhook verification | Create GitHub App (precise steps in `registry.ts` / admin page). **Built — PR for Stage 3** |
| 4 | **Vercel** | Integration install + 1 h token minting, project create + Git link, env vars, real deployment + polling, logs, live URL, rollback (approval), **workflow A** | Create Vercel Integration. Customer: install Vercel's GitHub App (manual, verified). **Built — PR for Stage 4** (rollback moved to Stage 8 with the approval flow) |
| 5 | **Supabase** | OAuth, org pick, free-project limit check + cost disclosure + approval, provisioning poll, keys → Vercel env, migrations, auth URLs, RLS, approvals page | Register Supabase OAuth app. **Built — merged (#448).** Region choice deferred (Supabase picks its default; the new `region_selection` shape isn't documented). The live signup/login check needs a real deployed site, so it moves to the Stage 6 end-to-end run |
| 6 | **Full workflow** | State machine, `magic_jobs` + pg_cron tick, idempotency/reconciliation, approvals, progress UI + `magic_get_setup_status`, resume, error recovery, end-to-end "Run Magic" | pg_cron config (`app_url`, `cron_secret`) as in existing cron migration; `CRON_SECRET` env. **Built — merged (#449)** (domain/email steps report "comes in Stage 7") |
| 7 | **Domains + email** | DoH detection, **workflows B and C** on Vercel APIs, registrar availability/purchase (approval), DNS snapshot + conflict detection + approval, redirects, SSL checks, nameserver-migration safety; Resend OAuth, domain + DNS, SPF/DKIM/DMARC, sending key, Supabase SMTP, test email, templates | Register Resend OAuth client. **7a (domains) built — PR for Stage 7a**: connect, exact records, Vercel-DNS records (additive only), HTTPS check, buy with approval. Nameserver migration + record replacement with approval moved to Stage 8. **7b (email) built — PR for Stage 7b**: Resend OAuth (metadata document, no registration needed), domain + exact records, Vercel-DNS records (additive only), SPF/DKIM verify, DMARC recommendation, sending-only key → Vercel secret, Supabase SMTP (never replacing another server), test email |
| 8 | **Intelligence + maintenance** | Repo-doc ↔ context refresh, health checks, diagnose, repair plans (approval), rollback, security audit, supported backups/restore plans, costs where reliable | none. **8a built — PR for Stage 8a**: health checks (+ hourly pg_cron), diagnose, runtime errors, database health, repairs (auto / approval / manual), rollback + undo and waking a paused database with approval. **8b built — PR for Stage 8b**: DNS snapshots + nameserver-move prep and record replacement with approval (switch stays manual), redirects with approval, security audit, configuration snapshots, backups list + restore plans + PITR with approval, costs as reported. Repo-doc refresh deferred |
| 9 | **Commercial** | Stripe billing for Magic plans, limit enforcement, usage, admin metrics, support tooling (audited), analytics; optional Stripe for customer sites | Stripe prices for Builder/Agency, Magic webhook endpoint + secret. **Built — PR for Stage 9**: Checkout + portal + signed idempotent webhook (Magic prices only), one effective-plan rule (paid, complimentary, account), feature gates (off until billing is live), block-new-keep-existing, usage, admin revenue/funnel/usage, audited support tools (comp plans, retry setups), customer Stripe keys → Vercel. Team invites deferred |
| 10 | **Hardening** | Security + tenant-isolation tests, integration + failure-recovery tests, performance, accessibility, mobile, docs, production rollout | — |

## Starter templates (Stage 3–5)

Next.js + TypeScript + Tailwind + Vercel + GitHub; Supabase and Resend only when
the plan needs them. Templates: `static-business`, `fullstack-auth`, `booking`,
`saas`. Each has a responsive accessible layout, SEO metadata, error boundaries,
env validation, security headers, `/api/health`, setup docs, and AI instructions
(`CLAUDE.md`, `AGENTS.md`).

**Stage 3 decision:** the starter is rendered by `lib/magic/templates/starter.ts`
(no template repository) and pushed as one commit into the customer's own new
repo. It carries the project's name, description and plan, `CLAUDE.md`,
`AGENTS.md`, `docs/{ARCHITECTURE,DATABASE,DEPLOYMENT,PROJECT_CONTEXT}.md`, and
Supabase client helpers only when the plan needs a database. Customer code is
still never hosted by Magic. Still to add in later stages: `/api/health`,
security headers, and booking/SaaS-specific pages.

## MVP acceptance (end of Stage 6 + 7)

The 15 acceptance criteria in the product brief, plus: resume without
duplicates, tenant isolation, no secrets to Claude/browser, Guestlist unaffected,
disconnect leaves infra running.
