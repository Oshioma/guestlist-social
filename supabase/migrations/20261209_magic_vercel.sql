-- ---------------------------------------------------------------------------
-- Magic Setup — Stage 4: Vercel.
--
--   * A Vercel integration installation (icfg_…) is a magic_provider_connections
--     row (provider 'vercel', external_account_id = installation id, metadata
--     holds team_id). One installation may be bound to only ONE Magic account
--     at a time, so a second workspace can never deploy into someone else's
--     Vercel team.
--   * magic_deployments gains error + inspector details and an 'initializing'
--     state is folded into 'building' by the app (no check change needed).
--   * Daily Supabase pg_cron purge of old Vercel webhook delivery ids.
--
-- Additive only. Idempotent. Depends on 20261206 + 20261208.
-- ---------------------------------------------------------------------------

begin;

create unique index if not exists magic_provider_connections_vercel_install_uidx
  on public.magic_provider_connections (external_account_id)
  where provider = 'vercel' and status in ('connected', 'expired', 'error');

alter table public.magic_deployments
  add column if not exists error_message text,
  add column if not exists inspector_url text,
  add column if not exists connection_id uuid references public.magic_provider_connections(id) on delete set null;

create or replace function public.magic_vercel_purge_expired()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.magic_webhook_events where provider = 'vercel' and received_at < now() - interval '30 days';
end
$$;

revoke all on function public.magic_vercel_purge_expired() from public, anon, authenticated;

commit;

-- Supabase-side schedule (pg_cron), outside the transaction so a missing
-- extension can't roll back the schema above. cron.schedule upserts by name.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('magic-vercel-purge-expired', '53 3 * * *', 'select public.magic_vercel_purge_expired()');
  end if;
end
$$;
