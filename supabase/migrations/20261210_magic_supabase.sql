-- ---------------------------------------------------------------------------
-- Magic Setup — Stage 5: Supabase.
--
--   * A Supabase OAuth grant (one organization) is a magic_provider_connections
--     row (provider 'supabase', external_account_id = organization slug).
--     Several Magic workspaces may each hold their OWN grant to the same
--     organization (each is a separate authorisation by a member of it), so
--     there is no cross-account uniqueness here, unlike Vercel installations.
--   * At most one live database per website (race guard for "create").
--   * Approvals record what happened when they were carried out, and at most
--     one pending "create database" request exists per website.
--   * magic_provider_resources.lease_until: a short lease so only one request
--     at a time finishes a database's setup steps.
--
-- Additive only. Idempotent. Depends on 20261206 + 20261208. No new tables
-- with retention needs: expired approvals are already handled by the daily
-- magic_purge_expired pg_cron job from 20261206.
-- ---------------------------------------------------------------------------

begin;

alter table public.magic_provider_resources
  add column if not exists lease_until timestamptz;

create unique index if not exists magic_provider_resources_one_supabase_db_uidx
  on public.magic_provider_resources (project_id)
  where provider = 'supabase' and resource_type = 'supabase_project' and status in ('creating', 'active', 'error');

alter table public.magic_approvals
  add column if not exists executed_at timestamptz,
  add column if not exists result jsonb,
  add column if not exists error text check (error is null or char_length(error) <= 1000);

create unique index if not exists magic_approvals_one_pending_db_uidx
  on public.magic_approvals (project_id, action)
  where status = 'pending' and action = 'supabase.create_database';

create index if not exists magic_approvals_account_pending_idx
  on public.magic_approvals (account_id, created_at desc)
  where status = 'pending';

commit;
