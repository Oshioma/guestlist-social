-- Magic Setup Stage 8b: DNS moves, redirects, security audit, backups, costs.
--
-- * magic_backups.details holds a Magic configuration snapshot (domains,
--   redirects, DNS records, setting NAMES, never values, the live deployment,
--   the latest commit, the table layout). Bounded in size. Written by the
--   service role only, like the rest of magic_backups.
-- * magic_dns_snapshots gets a size bound and an account index.
-- * magic_prune_snapshots() + pg_cron job "magic-retention-daily": drop
--   expired configuration snapshots and DNS snapshots older than 180 days,
--   always keeping each domain's newest pre-move snapshot (the baseline the
--   post-move check compares with).
-- * New approval actions (vercel.prepare_dns_zone, vercel.replace_dns_record,
--   vercel.set_redirects, supabase.restore_pitr) need no schema change:
--   magic_approvals.action has no check constraint.

begin;

alter table public.magic_backups
  add column if not exists details jsonb not null default '{}'::jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'magic_backups_details_size') then
    alter table public.magic_backups
      add constraint magic_backups_details_size check (octet_length(details::text) <= 1000000);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_backups_summary_len') then
    alter table public.magic_backups
      add constraint magic_backups_summary_len check (summary is null or char_length(summary) <= 500);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_dns_snapshots_records_size') then
    alter table public.magic_dns_snapshots
      add constraint magic_dns_snapshots_records_size check (jsonb_typeof(records) = 'array' and octet_length(records::text) <= 500000);
  end if;
end
$$;

create index if not exists magic_backups_kind_idx on public.magic_backups (account_id, project_id, kind, created_at desc);
create index if not exists magic_dns_snapshots_account_idx on public.magic_dns_snapshots (account_id, captured_at desc);

create or replace function public.magic_prune_snapshots()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.magic_backups
   where provider = 'magic' and expires_at is not null and expires_at < now();

  delete from public.magic_dns_snapshots s
   where s.captured_at < now() - interval '180 days'
     and s.id <> coalesce((
       select k.id from public.magic_dns_snapshots k
        where k.domain_id = s.domain_id and k.reason = 'pre_migration'
        order by k.captured_at desc limit 1
     ), '00000000-0000-0000-0000-000000000000'::uuid);
end;
$$;

revoke all on function public.magic_prune_snapshots() from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.magic_prune_snapshots() from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on function public.magic_prune_snapshots() from authenticated;
  end if;
end
$$;

commit;

-- Supabase-side schedule (outside the transaction so a missing extension
-- can't roll back the schema above). Pure SQL: no app round trip needed.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('magic-retention-daily', '41 3 * * *', $cron$select public.magic_prune_snapshots()$cron$);
  end if;
end
$$;
