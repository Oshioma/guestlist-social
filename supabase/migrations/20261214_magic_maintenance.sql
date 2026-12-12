-- Magic Setup — Stage 8a: maintenance (health checks, diagnose, repair, rollback).
--
-- * magic_health_checks (created in the foundation migration) gains run_id and
--   area, so one health check run is a group of rows (one per check).
-- * magic_projects gains health_status / health_checked_at: the latest
--   summary, written only by the service role (a trigger keeps customers'
--   own updates from changing them).
-- * Approvals gain two actions handled in code: "vercel.set_production"
--   (rollback / undo rollback) and "supabase.restore_project" (wake a paused
--   database). magic_approvals.action has no check constraint, so no change.
-- * pg_cron job "magic-health-hourly": every hour, the app checks up to ten
--   live websites that haven't been checked in 24 hours (read-only).

begin;

alter table public.magic_health_checks
  add column if not exists run_id uuid,
  add column if not exists area   text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'magic_health_checks_area_check') then
    alter table public.magic_health_checks
      add constraint magic_health_checks_area_check
      check (area is null or area in ('accounts', 'repository', 'hosting', 'website', 'domains', 'database', 'email', 'setup'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_health_checks_summary_len') then
    alter table public.magic_health_checks
      add constraint magic_health_checks_summary_len check (char_length(summary) <= 1000 and char_length(check_key) <= 120);
  end if;
end
$$;

create index if not exists magic_health_checks_run_idx
  on public.magic_health_checks (account_id, project_id, run_id);

alter table public.magic_projects
  add column if not exists health_status     text,
  add column if not exists health_checked_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'magic_projects_health_status_check') then
    alter table public.magic_projects
      add constraint magic_projects_health_status_check
      check (health_status is null or health_status in ('ok', 'warn', 'fail', 'unknown'));
  end if;
end
$$;

create index if not exists magic_projects_health_due_idx
  on public.magic_projects (health_checked_at nulls first)
  where status in ('active', 'attention');

-- Only the service role may change the health summary.
create or replace function public.magic_projects_guard_health()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- Requests from signed-in customers run as "authenticated" (or "anon").
  if current_user in ('authenticated', 'anon') then
    new.health_status := old.health_status;
    new.health_checked_at := old.health_checked_at;
  end if;
  return new;
end
$$;

drop trigger if exists magic_projects_guard_health on public.magic_projects;
create trigger magic_projects_guard_health
  before update of health_status, health_checked_at on public.magic_projects
  for each row execute function public.magic_projects_guard_health();

commit;

-- Supabase-side schedule (outside the transaction so a missing extension
-- can't roll back the schema above). cron.schedule upserts by name.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_proc where proname = 'call_app_cron') then
    perform cron.schedule('magic-health-hourly', '23 * * * *', $cron$select public.call_app_cron('/api/magic/cron/health')$cron$);
  end if;
end
$$;
