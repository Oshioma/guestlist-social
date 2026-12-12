-- ---------------------------------------------------------------------------
-- Magic Setup — Stage 6: workflow engine.
--
--   * Jobs are claimed by public.magic_claim_jobs (FOR UPDATE SKIP LOCKED),
--     one running job per workflow at a time; jobs whose runner died are put
--     back after 5 minutes.
--   * At most one queued/running job per workflow (DB-enforced).
--   * "partially_complete" now counts as finished for the one-live-workflow
--     rule (a website that's live but waiting for Stage 7 domain/email work
--     can start a new setup run later).
--   * Steps remember since when they've been waiting, and which approval
--     they're waiting for.
--   * Supabase pg_cron calls /api/magic/cron/tick every minute through the
--     existing public.call_app_cron helper (20260824_supabase_cron_schedules),
--     which does nothing until cron_runtime_config has app_url + cron_secret.
--
-- Additive only. Idempotent. Depends on 20261206.
-- ---------------------------------------------------------------------------

begin;

drop index if exists public.magic_workflows_one_active;
create unique index if not exists magic_workflows_one_live
  on public.magic_workflows (project_id, kind)
  where status not in ('failed', 'completed', 'cancelled', 'partially_complete');

alter table public.magic_workflow_steps
  add column if not exists waiting_since timestamptz,
  add column if not exists approval_id uuid references public.magic_approvals(id) on delete set null;

create unique index if not exists magic_jobs_one_live_per_workflow
  on public.magic_jobs (workflow_id)
  where workflow_id is not null and status in ('queued', 'running');

create or replace function public.magic_claim_jobs(p_worker text, p_limit integer default 5, p_workflow uuid default null)
returns setof public.magic_jobs
language plpgsql
security definer
set search_path = public
as $$
begin
  -- A runner that died mid-job: put its job back (its attempt still counts).
  update public.magic_jobs
     set status = 'queued', locked_at = null, locked_by = null,
         last_error = coalesce(last_error, 'Interrupted; trying again')
   where status = 'running' and locked_at < now() - interval '5 minutes';

  return query
  update public.magic_jobs j
     set status = 'running', locked_at = now(), locked_by = left(p_worker, 100), attempts = j.attempts + 1
   where j.id in (
     select c.id
       from public.magic_jobs c
      where c.status = 'queued'
        and c.run_after <= now()
        and (p_workflow is null or c.workflow_id = p_workflow)
      order by c.run_after
      for update skip locked
      limit least(greatest(coalesce(p_limit, 5), 1), 20)
   )
  returning j.*;
end
$$;

revoke all on function public.magic_claim_jobs(text, integer, uuid) from public, anon, authenticated;
grant execute on function public.magic_claim_jobs(text, integer, uuid) to service_role;

commit;

-- Supabase-side schedule, outside the transaction so a missing extension
-- can't roll back the schema above. cron.schedule upserts by name.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_proc where proname = 'call_app_cron') then
    perform cron.schedule('magic-workflow-tick', '* * * * *', $cron$select public.call_app_cron('/api/magic/cron/tick')$cron$);
  end if;
end
$$;
