-- ---------------------------------------------------------------------------
-- Magic Setup — Stage 1 foundation schema.
--
-- Magic Setup (/magic) is a separate product that lives in this repository.
-- Every object here is namespaced `magic_` and nothing references a Guestlist
-- Social table (clients, teams, …), so Magic can be lifted into its own
-- repository/Supabase project later. Its only shared dependency is auth.users.
--
-- Tenancy model
--   magic_accounts      — a customer workspace (one per sign-up by default;
--                         Agency plans can hold several members).
--   magic_memberships   — (account, user, role). RLS on every customer table
--                         resolves through public.magic_account_ids().
--
-- Access tiers
--   * Customer-readable  — RLS select policy for members of the account.
--   * Customer-writable  — only magic_projects / magic_project_context /
--                          magic_notifications (read flag), owner/admin role.
--   * Service-role only  — RLS ENABLED with NO policies: credentials, jobs,
--                          OAuth state, webhook events, platform admins. The
--                          publishable/anon key can never read them.
--
-- Secrets are never stored in plain text. magic_credentials holds AES-256-GCM
-- ciphertext produced by the app (lib/magic/crypto.ts) with a key that lives
-- only in the Vercel env (MAGIC_ENCRYPTION_KEY) — never in this database.
--
-- Idempotent: safe to replay.
-- ---------------------------------------------------------------------------

begin;

-- ── Shared trigger ──────────────────────────────────────────────────────────
create or replace function public.magic_touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end
$$;

-- ── Accounts & memberships ──────────────────────────────────────────────────
create table if not exists public.magic_accounts (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 120),
  plan_id     text not null default 'free',
  created_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.magic_memberships (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null references public.magic_accounts(id) on delete cascade,
  user_id     uuid not null references auth.users(id) on delete cascade,
  role        text not null default 'owner' check (role in ('owner', 'admin', 'member')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (account_id, user_id)
);
create index if not exists magic_memberships_user_idx on public.magic_memberships (user_id);

-- Platform operators of Magic itself (the /magic/admin dashboard). Kept apart
-- from Guestlist's user_roles so Magic stays extractable. Service-role only.
create table if not exists public.magic_platform_admins (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  created_at  timestamptz not null default now()
);

-- Account ids the caller belongs to. SECURITY DEFINER so policies on
-- magic_memberships itself don't recurse.
create or replace function public.magic_account_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select account_id from public.magic_memberships where user_id = auth.uid()
$$;

-- Account ids where the caller may change things (owner/admin).
create or replace function public.magic_writable_account_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select account_id from public.magic_memberships
   where user_id = auth.uid() and role in ('owner', 'admin')
$$;

revoke all on function public.magic_account_ids() from public, anon;
revoke all on function public.magic_writable_account_ids() from public, anon;
grant execute on function public.magic_account_ids() to authenticated, service_role;
grant execute on function public.magic_writable_account_ids() to authenticated, service_role;

-- ── Projects (websites) ─────────────────────────────────────────────────────
-- A project is created the moment onboarding starts (status 'onboarding') so
-- the website and Claude share one persistent onboarding state.
create table if not exists public.magic_projects (
  id               uuid primary key default gen_random_uuid(),
  account_id       uuid not null references public.magic_accounts(id) on delete cascade,
  name             text not null default 'My website' check (char_length(name) between 1 and 80),
  slug             text not null check (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  description      text check (description is null or char_length(description) <= 1000),
  site_type        text,
  status           text not null default 'onboarding' check (status in
                     ('onboarding', 'planned', 'provisioning', 'active', 'attention', 'paused', 'archived')),
  onboarding_step  text not null default 'site_type',
  requirements     jsonb not null default '{}'::jsonb,
  setup_plan       jsonb,
  -- Domain workflow (see docs/magic/ARCHITECTURE.md §Domains):
  --   vercel_url   A — no domain yet; live on the Vercel-provided URL
  --   external_dns B — owns a domain whose DNS is hosted elsewhere
  --   vercel_dns   C — domain already on Vercel nameservers
  domain_workflow  text check (domain_workflow in ('vercel_url', 'external_dns', 'vercel_dns')),
  live_url         text,
  primary_domain   text,
  created_by       uuid references auth.users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  archived_at      timestamptz,
  unique (account_id, slug)
);
create index if not exists magic_projects_account_idx on public.magic_projects (account_id, status);

-- ── Provider connections (metadata only — tokens live in magic_credentials) ─
create table if not exists public.magic_provider_connections (
  id                     uuid primary key default gen_random_uuid(),
  account_id             uuid not null references public.magic_accounts(id) on delete cascade,
  provider               text not null check (provider in
                           ('github', 'vercel', 'supabase', 'resend', 'stripe', 'sentry', 'google')),
  status                 text not null default 'pending' check (status in
                           ('pending', 'connected', 'expired', 'revoked', 'error')),
  external_account_id    text,
  external_account_name  text,
  scopes                 text[] not null default '{}',
  connected_by           uuid references auth.users(id) on delete set null,
  connected_at           timestamptz,
  last_verified_at       timestamptz,
  revoked_at             timestamptz,
  last_error             text,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create unique index if not exists magic_provider_connections_uniq
  on public.magic_provider_connections (account_id, provider, coalesce(external_account_id, ''));

-- Encrypted secrets. SERVICE ROLE ONLY (no policies). Never selected into a
-- response, a log line or an MCP result.
create table if not exists public.magic_credentials (
  id             uuid primary key default gen_random_uuid(),
  account_id     uuid not null references public.magic_accounts(id) on delete cascade,
  connection_id  uuid references public.magic_provider_connections(id) on delete cascade,
  project_id     uuid references public.magic_projects(id) on delete cascade,
  kind           text not null check (kind in
                   ('access_token', 'refresh_token', 'api_key', 'db_password', 'webhook_secret', 'other')),
  label          text,
  ciphertext     text not null,
  iv             text not null,
  auth_tag       text not null,
  key_version    integer not null default 1,
  expires_at     timestamptz,
  rotated_at     timestamptz,
  revoked_at     timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists magic_credentials_connection_idx on public.magic_credentials (connection_id, kind);

-- Every external resource Magic creates is recorded the instant the provider
-- returns its id, so a retry finds it instead of creating a duplicate.
create table if not exists public.magic_provider_resources (
  id             uuid primary key default gen_random_uuid(),
  account_id     uuid not null references public.magic_accounts(id) on delete cascade,
  project_id     uuid not null references public.magic_projects(id) on delete cascade,
  connection_id  uuid references public.magic_provider_connections(id) on delete set null,
  provider       text not null,
  resource_type  text not null,
  external_id    text not null,
  external_name  text,
  external_url   text,
  status         text not null default 'active' check (status in ('creating', 'active', 'error', 'detached')),
  metadata       jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (project_id, provider, resource_type, external_id)
);
create index if not exists magic_provider_resources_project_idx on public.magic_provider_resources (project_id);

-- ── Workflow engine ─────────────────────────────────────────────────────────
create table if not exists public.magic_workflows (
  id               uuid primary key default gen_random_uuid(),
  account_id       uuid not null references public.magic_accounts(id) on delete cascade,
  project_id       uuid not null references public.magic_projects(id) on delete cascade,
  kind             text not null default 'initial_setup',
  status           text not null default 'pending' check (status in
                     ('pending', 'awaiting_authorisation', 'awaiting_approval', 'queued', 'running',
                      'retrying', 'awaiting_external_verification', 'failed', 'partially_complete',
                      'completed', 'cancelled')),
  idempotency_key  text not null,
  current_step     text,
  plan             jsonb not null default '{}'::jsonb,
  last_error       text,
  created_by       uuid references auth.users(id) on delete set null,
  started_at       timestamptz,
  completed_at     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (account_id, idempotency_key)
);
create index if not exists magic_workflows_project_idx on public.magic_workflows (project_id, created_at desc);
-- At most one live workflow of a kind per project — the DB, not the caller,
-- stops a refresh or a second Claude chat from starting a parallel setup.
create unique index if not exists magic_workflows_one_active
  on public.magic_workflows (project_id, kind)
  where status not in ('failed', 'completed', 'cancelled');

create table if not exists public.magic_workflow_steps (
  id               uuid primary key default gen_random_uuid(),
  workflow_id      uuid not null references public.magic_workflows(id) on delete cascade,
  account_id       uuid not null references public.magic_accounts(id) on delete cascade,
  step_key         text not null,
  position         integer not null,
  status           text not null default 'pending' check (status in
                     ('pending', 'skipped', 'awaiting_authorisation', 'awaiting_approval', 'queued', 'running',
                      'retrying', 'awaiting_external_verification', 'failed', 'completed', 'cancelled')),
  attempts         integer not null default 0,
  max_attempts     integer not null default 5,
  next_attempt_at  timestamptz,
  last_error       text,
  output           jsonb not null default '{}'::jsonb,
  started_at       timestamptz,
  completed_at     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (workflow_id, step_key)
);

-- Durable job queue, drained by a Supabase pg_cron → app route tick (Stage 6).
-- SERVICE ROLE ONLY.
create table if not exists public.magic_jobs (
  id               uuid primary key default gen_random_uuid(),
  account_id       uuid not null references public.magic_accounts(id) on delete cascade,
  workflow_id      uuid references public.magic_workflows(id) on delete cascade,
  step_id          uuid references public.magic_workflow_steps(id) on delete cascade,
  kind             text not null,
  payload          jsonb not null default '{}'::jsonb,
  status           text not null default 'queued' check (status in
                     ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  attempts         integer not null default 0,
  max_attempts     integer not null default 5,
  run_after        timestamptz not null default now(),
  locked_at        timestamptz,
  locked_by        text,
  last_error       text,
  idempotency_key  text not null unique,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists magic_jobs_ready_idx on public.magic_jobs (status, run_after) where status = 'queued';

create table if not exists public.magic_approvals (
  id               uuid primary key default gen_random_uuid(),
  account_id       uuid not null references public.magic_accounts(id) on delete cascade,
  project_id       uuid references public.magic_projects(id) on delete cascade,
  workflow_id      uuid references public.magic_workflows(id) on delete cascade,
  action           text not null,
  risk             text not null default 'medium' check (risk in ('low', 'medium', 'high')),
  summary          text not null,
  plan             jsonb not null default '{}'::jsonb,
  status           text not null default 'pending' check (status in
                     ('pending', 'approved', 'rejected', 'expired', 'consumed')),
  requested_via    text not null default 'web' check (requested_via in ('web', 'claude', 'system')),
  decided_by       uuid references auth.users(id) on delete set null,
  decided_at       timestamptz,
  expires_at       timestamptz not null default (now() + interval '24 hours'),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists magic_approvals_pending_idx on public.magic_approvals (account_id, status);

-- ── Audit log (customer-visible; details are redacted before insert) ────────
create table if not exists public.magic_operation_logs (
  id             bigint generated always as identity primary key,
  account_id     uuid not null references public.magic_accounts(id) on delete cascade,
  project_id     uuid references public.magic_projects(id) on delete cascade,
  actor_type     text not null check (actor_type in ('user', 'claude', 'system', 'admin')),
  actor_user_id  uuid references auth.users(id) on delete set null,
  action         text not null,
  outcome        text not null default 'success' check (outcome in ('success', 'failure', 'denied', 'pending')),
  summary        text not null,
  details        jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now()
);
create index if not exists magic_operation_logs_account_idx on public.magic_operation_logs (account_id, created_at desc);
create index if not exists magic_operation_logs_project_idx on public.magic_operation_logs (project_id, created_at desc);

-- ── Environment-variable registry (names & status only — never values) ─────
create table if not exists public.magic_environment_variables (
  id                uuid primary key default gen_random_uuid(),
  account_id        uuid not null references public.magic_accounts(id) on delete cascade,
  project_id        uuid not null references public.magic_projects(id) on delete cascade,
  name              text not null check (name ~ '^[A-Z][A-Z0-9_]{0,127}$'),
  source_provider   text not null,
  destination       text not null default 'vercel',
  environment       text not null check (environment in ('production', 'preview', 'development')),
  visibility        text not null check (visibility in ('public', 'secret')),
  status            text not null default 'pending' check (status in ('pending', 'configured', 'stale', 'error', 'revoked')),
  last_verified_at  timestamptz,
  last_error        text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (project_id, name, destination, environment)
);

-- ── Deployments ─────────────────────────────────────────────────────────────
create table if not exists public.magic_deployments (
  id                      uuid primary key default gen_random_uuid(),
  account_id              uuid not null references public.magic_accounts(id) on delete cascade,
  project_id              uuid not null references public.magic_projects(id) on delete cascade,
  provider                text not null default 'vercel',
  provider_deployment_id  text not null,
  url                     text,
  state                   text not null default 'queued' check (state in
                            ('queued', 'building', 'ready', 'error', 'canceled')),
  target                  text check (target in ('production', 'preview')),
  git_ref                 text,
  git_sha                 text,
  commit_message          text,
  created_at_provider     timestamptz,
  ready_at                timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  unique (provider, provider_deployment_id)
);
create index if not exists magic_deployments_project_idx on public.magic_deployments (project_id, created_at desc);

-- ── Domains & DNS ───────────────────────────────────────────────────────────
create table if not exists public.magic_domains (
  id                    uuid primary key default gen_random_uuid(),
  account_id            uuid not null references public.magic_accounts(id) on delete cascade,
  project_id            uuid not null references public.magic_projects(id) on delete cascade,
  hostname              text not null check (hostname ~ '^[a-z0-9.-]{1,253}$'),
  is_apex               boolean not null default true,
  is_canonical          boolean not null default false,
  redirect_to           text,
  workflow              text not null check (workflow in ('vercel_url', 'external_dns', 'vercel_dns')),
  dns_provider          text,          -- 'vercel', or a detected external provider label
  nameservers           text[] not null default '{}',
  verification_status   text not null default 'pending' check (verification_status in
                          ('pending', 'verified', 'misconfigured', 'error')),
  ssl_status            text not null default 'pending' check (ssl_status in ('pending', 'issued', 'error')),
  last_checked_at       timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (project_id, hostname)
);

-- Point-in-time copy of a domain's DNS records, taken BEFORE any nameserver
-- migration or record change, so nothing (especially MX/SPF/DKIM/verification
-- TXT records) is lost and every change can be compared and reversed.
create table if not exists public.magic_dns_snapshots (
  id           uuid primary key default gen_random_uuid(),
  account_id   uuid not null references public.magic_accounts(id) on delete cascade,
  domain_id    uuid not null references public.magic_domains(id) on delete cascade,
  reason       text not null check (reason in ('pre_migration', 'pre_change', 'post_change', 'scheduled')),
  source       text not null,           -- 'public_dns' | 'vercel_api' | …
  records      jsonb not null default '[]'::jsonb,
  captured_at  timestamptz not null default now()
);
create index if not exists magic_dns_snapshots_domain_idx on public.magic_dns_snapshots (domain_id, captured_at desc);

-- ── Email (transactional, via Resend) ───────────────────────────────────────
create table if not exists public.magic_email_configurations (
  id                  uuid primary key default gen_random_uuid(),
  account_id          uuid not null references public.magic_accounts(id) on delete cascade,
  project_id          uuid not null references public.magic_projects(id) on delete cascade,
  provider            text not null default 'resend',
  sending_domain      text not null,
  from_address        text,
  external_domain_id  text,
  status              text not null default 'pending' check (status in
                        ('pending', 'dns_required', 'verifying', 'verified', 'error')),
  spf_status          text not null default 'unknown',
  dkim_status         text not null default 'unknown',
  dmarc_status        text not null default 'unknown',
  supabase_smtp       boolean not null default false,
  last_test_sent_at   timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (project_id, provider, sending_domain)
);

-- ── Health, security, backups ───────────────────────────────────────────────
create table if not exists public.magic_health_checks (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null references public.magic_accounts(id) on delete cascade,
  project_id  uuid not null references public.magic_projects(id) on delete cascade,
  check_key   text not null,
  status      text not null check (status in ('ok', 'warn', 'fail', 'unknown')),
  summary     text not null,
  details     jsonb not null default '{}'::jsonb,
  checked_at  timestamptz not null default now()
);
create index if not exists magic_health_checks_project_idx on public.magic_health_checks (project_id, checked_at desc);

create table if not exists public.magic_security_findings (
  id           uuid primary key default gen_random_uuid(),
  account_id   uuid not null references public.magic_accounts(id) on delete cascade,
  project_id   uuid not null references public.magic_projects(id) on delete cascade,
  code         text not null,
  severity     text not null check (severity in ('info', 'low', 'medium', 'high', 'critical')),
  title        text not null,
  description  text not null,
  status       text not null default 'open' check (status in ('open', 'resolved', 'ignored')),
  detected_at  timestamptz not null default now(),
  resolved_at  timestamptz,
  updated_at   timestamptz not null default now()
);
create unique index if not exists magic_security_findings_open_uniq
  on public.magic_security_findings (project_id, code) where status = 'open';

create table if not exists public.magic_backups (
  id            uuid primary key default gen_random_uuid(),
  account_id    uuid not null references public.magic_accounts(id) on delete cascade,
  project_id    uuid not null references public.magic_projects(id) on delete cascade,
  provider      text not null,
  kind          text not null,
  status        text not null default 'pending' check (status in ('pending', 'running', 'completed', 'failed', 'expired')),
  external_ref  text,
  summary       text,
  created_at    timestamptz not null default now(),
  completed_at  timestamptz,
  expires_at    timestamptz
);
create index if not exists magic_backups_project_idx on public.magic_backups (project_id, created_at desc);

-- ── Project intelligence ────────────────────────────────────────────────────
create table if not exists public.magic_project_context (
  project_id         uuid primary key references public.magic_projects(id) on delete cascade,
  account_id         uuid not null references public.magic_accounts(id) on delete cascade,
  summary            text not null default '',
  audience           text,
  architecture       jsonb not null default '{}'::jsonb,
  decisions          jsonb not null default '[]'::jsonb,
  known_issues       jsonb not null default '[]'::jsonb,
  outstanding_tasks  jsonb not null default '[]'::jsonb,
  conventions        text,
  source             text not null default 'onboarding',
  version            integer not null default 1,
  refreshed_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- ── Commercial ──────────────────────────────────────────────────────────────
create table if not exists public.magic_subscriptions (
  account_id              uuid primary key references public.magic_accounts(id) on delete cascade,
  plan_id                 text not null default 'free',
  status                  text not null default 'active' check (status in
                            ('active', 'trialing', 'past_due', 'canceled', 'incomplete')),
  stripe_customer_id      text unique,
  stripe_subscription_id  text unique,
  current_period_end      timestamptz,
  cancel_at_period_end    boolean not null default false,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

create table if not exists public.magic_usage_events (
  id          bigint generated always as identity primary key,
  account_id  uuid not null references public.magic_accounts(id) on delete cascade,
  project_id  uuid references public.magic_projects(id) on delete set null,
  event       text not null,
  quantity    integer not null default 1,
  created_at  timestamptz not null default now()
);
create index if not exists magic_usage_events_account_idx on public.magic_usage_events (account_id, created_at desc);

create table if not exists public.magic_notifications (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null references public.magic_accounts(id) on delete cascade,
  user_id     uuid references auth.users(id) on delete cascade,
  project_id  uuid references public.magic_projects(id) on delete cascade,
  kind        text not null,
  title       text not null,
  body        text,
  action_url  text,
  read_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists magic_notifications_account_idx on public.magic_notifications (account_id, created_at desc);

-- Provider webhooks: dedupe by (provider, event_id). SERVICE ROLE ONLY. Only a
-- digest of the payload is kept, never the raw body.
create table if not exists public.magic_webhook_events (
  id              uuid primary key default gen_random_uuid(),
  provider        text not null,
  event_id        text not null,
  event_type      text,
  account_id      uuid references public.magic_accounts(id) on delete cascade,
  status          text not null default 'received' check (status in ('received', 'processed', 'ignored', 'failed')),
  payload_digest  text,
  received_at     timestamptz not null default now(),
  processed_at    timestamptz,
  unique (provider, event_id)
);

-- OAuth "state" + PKCE verifier for provider authorisations (Stage 3+).
-- Only a hash of the state is stored; the verifier is encrypted. SERVICE ROLE ONLY.
create table if not exists public.magic_oauth_states (
  state_hash         text primary key,
  account_id         uuid not null references public.magic_accounts(id) on delete cascade,
  user_id            uuid not null references auth.users(id) on delete cascade,
  provider           text not null,
  verifier_cipher    text,
  verifier_iv        text,
  verifier_tag       text,
  return_to          text,
  expires_at         timestamptz not null default (now() + interval '10 minutes'),
  used_at            timestamptz,
  created_at         timestamptz not null default now()
);

-- ── updated_at triggers ─────────────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array[
    'magic_accounts', 'magic_memberships', 'magic_projects', 'magic_provider_connections',
    'magic_credentials', 'magic_provider_resources', 'magic_workflows', 'magic_workflow_steps',
    'magic_jobs', 'magic_approvals', 'magic_environment_variables', 'magic_deployments',
    'magic_domains', 'magic_email_configurations', 'magic_security_findings',
    'magic_project_context', 'magic_subscriptions'
  ] loop
    execute format('drop trigger if exists %I on public.%I', t || '_touch', t);
    execute format(
      'create trigger %I before update on public.%I for each row execute function public.magic_touch_updated_at()',
      t || '_touch', t);
  end loop;
end
$$;

-- ── Row-level security ──────────────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array[
    'magic_accounts', 'magic_memberships', 'magic_platform_admins', 'magic_projects',
    'magic_provider_connections', 'magic_credentials', 'magic_provider_resources',
    'magic_workflows', 'magic_workflow_steps', 'magic_jobs', 'magic_approvals',
    'magic_operation_logs', 'magic_environment_variables', 'magic_deployments',
    'magic_domains', 'magic_dns_snapshots', 'magic_email_configurations',
    'magic_health_checks', 'magic_security_findings', 'magic_backups',
    'magic_project_context', 'magic_subscriptions', 'magic_usage_events',
    'magic_notifications', 'magic_webhook_events', 'magic_oauth_states'
  ] loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end
$$;

-- Member read access on customer-visible tables (keyed by account_id).
do $$
declare t text;
begin
  foreach t in array array[
    'magic_projects', 'magic_provider_connections', 'magic_provider_resources',
    'magic_workflows', 'magic_workflow_steps', 'magic_approvals', 'magic_operation_logs',
    'magic_environment_variables', 'magic_deployments', 'magic_domains', 'magic_dns_snapshots',
    'magic_email_configurations', 'magic_health_checks', 'magic_security_findings',
    'magic_backups', 'magic_project_context', 'magic_subscriptions', 'magic_usage_events'
  ] loop
    execute format('drop policy if exists %I on public.%I', t || '_member_select', t);
    execute format(
      'create policy %I on public.%I for select to authenticated using (account_id in (select public.magic_account_ids()))',
      t || '_member_select', t);
  end loop;
end
$$;

drop policy if exists magic_accounts_member_select on public.magic_accounts;
create policy magic_accounts_member_select on public.magic_accounts
  for select to authenticated
  using (id in (select public.magic_account_ids()));

drop policy if exists magic_accounts_owner_update on public.magic_accounts;
create policy magic_accounts_owner_update on public.magic_accounts
  for update to authenticated
  using (id in (select public.magic_writable_account_ids()))
  with check (id in (select public.magic_writable_account_ids()));

-- Members see every membership row of their own accounts (team list).
drop policy if exists magic_memberships_member_select on public.magic_memberships;
create policy magic_memberships_member_select on public.magic_memberships
  for select to authenticated
  using (account_id in (select public.magic_account_ids()));

-- Projects: owner/admin can create and edit.
drop policy if exists magic_projects_writer_insert on public.magic_projects;
create policy magic_projects_writer_insert on public.magic_projects
  for insert to authenticated
  with check (account_id in (select public.magic_writable_account_ids()));

drop policy if exists magic_projects_writer_update on public.magic_projects;
create policy magic_projects_writer_update on public.magic_projects
  for update to authenticated
  using (account_id in (select public.magic_writable_account_ids()))
  with check (account_id in (select public.magic_writable_account_ids()));

drop policy if exists magic_project_context_writer_write on public.magic_project_context;
create policy magic_project_context_writer_write on public.magic_project_context
  for all to authenticated
  using (account_id in (select public.magic_writable_account_ids()))
  with check (account_id in (select public.magic_writable_account_ids()));

-- Notifications: a member sees account-wide ones and their own; may mark read.
drop policy if exists magic_notifications_member_select on public.magic_notifications;
create policy magic_notifications_member_select on public.magic_notifications
  for select to authenticated
  using (account_id in (select public.magic_account_ids())
         and (user_id is null or user_id = auth.uid()));

drop policy if exists magic_notifications_member_update on public.magic_notifications;
create policy magic_notifications_member_update on public.magic_notifications
  for update to authenticated
  using (account_id in (select public.magic_account_ids())
         and (user_id is null or user_id = auth.uid()))
  with check (account_id in (select public.magic_account_ids()));

-- Deliberately NO policies (service role only):
--   magic_platform_admins, magic_credentials, magic_jobs,
--   magic_webhook_events, magic_oauth_states.

-- ── Account bootstrap ───────────────────────────────────────────────────────
-- Idempotent: returns the caller's first account, creating one (plus an
-- owner membership and a free subscription row) if they have none.
create or replace function public.magic_ensure_account(p_user uuid, p_name text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  acct uuid;
begin
  if p_user is null then
    raise exception 'magic_ensure_account: user required';
  end if;

  select account_id into acct
    from public.magic_memberships
   where user_id = p_user
   order by created_at asc
   limit 1;
  if acct is not null then
    return acct;
  end if;

  -- Serialise concurrent first visits for the same user.
  perform pg_advisory_xact_lock(hashtext('magic_ensure_account:' || p_user::text));
  select account_id into acct from public.magic_memberships where user_id = p_user limit 1;
  if acct is not null then
    return acct;
  end if;

  insert into public.magic_accounts (name, created_by)
  values (coalesce(nullif(trim(p_name), ''), 'My workspace'), p_user)
  returning id into acct;

  insert into public.magic_memberships (account_id, user_id, role)
  values (acct, p_user, 'owner');

  insert into public.magic_subscriptions (account_id, plan_id, status)
  values (acct, 'free', 'active')
  on conflict (account_id) do nothing;

  return acct;
end
$$;

-- Called only from the server with the service role, passing the
-- authenticated user's id — never exposed to browser clients.
revoke all on function public.magic_ensure_account(uuid, text) from public, anon, authenticated;
grant execute on function public.magic_ensure_account(uuid, text) to service_role;

-- ── Data retention ──────────────────────────────────────────────────────────
create or replace function public.magic_purge_expired()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.magic_oauth_states where expires_at < now() - interval '1 day';
  delete from public.magic_webhook_events where received_at < now() - interval '90 days';
  delete from public.magic_jobs
   where status in ('succeeded', 'cancelled') and updated_at < now() - interval '30 days';
  delete from public.magic_notifications
   where read_at is not null and read_at < now() - interval '180 days';
  delete from public.magic_health_checks where checked_at < now() - interval '180 days';
  delete from public.magic_operation_logs where created_at < now() - interval '400 days';
  delete from public.magic_usage_events where created_at < now() - interval '730 days';
  update public.magic_approvals set status = 'expired'
   where status = 'pending' and expires_at < now();
end
$$;

revoke all on function public.magic_purge_expired() from public, anon, authenticated;

commit;

-- Supabase-side schedule (pg_cron is enabled by 20260824_supabase_cron_schedules).
-- Runs as postgres, outside the transaction so a missing extension can't roll
-- back the schema above.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('magic-purge-expired', '17 3 * * *', 'select public.magic_purge_expired()');
  end if;
end
$$;
