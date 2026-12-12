-- ---------------------------------------------------------------------------
-- Magic Setup — Stage 3: GitHub.
--
--   * magic_provider_connections gains a refresh lease. GitHub refresh tokens
--     are single use, so two requests refreshing at once would break the
--     connection; only the holder of the lease refreshes.
--   * magic_provider_installations: the GitHub App installations (which
--     accounts/orgs Magic may create repositories in). Readable by members;
--     written by the server (callback + webhooks) only.
--   * magic_oauth_states gains `mode` + `context` (install vs authorise flow,
--     and the project the connection was started from).
--   * Daily Supabase pg_cron purge of spent OAuth states and old webhook ids.
--
-- Additive only. Idempotent. Depends on 20261206_magic_foundation.sql.
-- ---------------------------------------------------------------------------

begin;

alter table public.magic_provider_connections
  add column if not exists refresh_lock_until timestamptz,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

alter table public.magic_oauth_states
  add column if not exists mode text,
  add column if not exists context jsonb not null default '{}'::jsonb;

create table if not exists public.magic_provider_installations (
  id                    uuid primary key default gen_random_uuid(),
  account_id            uuid not null references public.magic_accounts(id) on delete cascade,
  connection_id         uuid references public.magic_provider_connections(id) on delete set null,
  provider              text not null check (provider in ('github')),
  external_id           text not null,
  target_type           text,
  target_login          text,
  target_id             text,
  repository_selection  text,
  status                text not null default 'active' check (status in ('active', 'suspended', 'deleted')),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (account_id, provider, external_id)
);
create index if not exists magic_provider_installations_ext_idx
  on public.magic_provider_installations (provider, external_id);

-- Webhooks look repositories up by GitHub's numeric repo id.
create index if not exists magic_provider_resources_ext_idx
  on public.magic_provider_resources (provider, resource_type, external_id);

drop trigger if exists magic_provider_installations_touch on public.magic_provider_installations;
create trigger magic_provider_installations_touch before update on public.magic_provider_installations
  for each row execute function public.magic_touch_updated_at();

alter table public.magic_provider_installations enable row level security;

drop policy if exists magic_provider_installations_member_select on public.magic_provider_installations;
create policy magic_provider_installations_member_select on public.magic_provider_installations
  for select to authenticated
  using (account_id in (select public.magic_account_ids()));

revoke insert, update, delete on public.magic_provider_installations from anon, authenticated;

-- Retention for GitHub flow records (run daily by pg_cron below):
--   * OAuth states: dead after 10 minutes; removed after a day.
--   * Webhook delivery records (ids + digests, no payloads): 30 days, long
--     enough to dedupe GitHub's redeliveries and to investigate failures.
create or replace function public.magic_github_purge_expired()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.magic_oauth_states where expires_at < now() - interval '1 day';
  delete from public.magic_webhook_events where provider = 'github' and received_at < now() - interval '30 days';
end
$$;

revoke all on function public.magic_github_purge_expired() from public, anon, authenticated;

commit;

-- Supabase-side schedule (pg_cron), outside the transaction so a missing
-- extension can't roll back the schema above. cron.schedule upserts by name.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('magic-github-purge-expired', '47 3 * * *', 'select public.magic_github_purge_expired()');
  end if;
end
$$;
