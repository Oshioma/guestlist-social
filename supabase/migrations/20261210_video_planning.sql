-- ---------------------------------------------------------------------------
-- AI video editor: reel planning.
--
--   match done (first time) → plan (per project): Claude groups the matched
--   footage into distinct reels, picks and orders the shots, and the worker
--   trims them to length and checks the rules (no reuse unless allowed, no
--   excluded or "avoid" footage, no padding with weak shots).
--
-- The plan is the editable edit-decision list (video_reels +
-- video_edit_decisions). Re-matching after a brief edit does NOT replace an
-- existing plan; the user re-plans explicitly.
-- ---------------------------------------------------------------------------

-- Plan summary: recommendation (e.g. "3 reels, not 5, because…"), notes,
-- unused-footage stats, the instruction used. Approval is its own column so
-- the render step (next phase) can key off it.
alter table public.video_projects
  add column if not exists plan jsonb not null default '{}'::jsonb,
  add column if not exists plan_approved_at timestamptz;

-- Queue planning for a project (deduped while one is active).
create or replace function public.video_enqueue_plan(p_project uuid, p_payload jsonb default '{}'::jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.video_enqueue_job('plan', 'plan:' || p_project::text, p_project, null, null,
                                   coalesce(p_payload, '{}'::jsonb));
end;
$$;

revoke execute on function public.video_enqueue_plan(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.video_enqueue_plan(uuid, jsonb) to service_role;

-- match done → plan automatically, but only if there's no plan yet (so a
-- re-match never wipes reels someone has been adjusting).
create or replace function public.video_jobs_chain_plan()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'done' and old.status <> 'done'
     and new.kind = 'match' and new.project_id is not null
     and not exists (select 1 from public.video_reels r where r.project_id = new.project_id)
     and exists (select 1 from public.video_projects p
                  where p.id = new.project_id and p.status in ('analysed', 'analysing'))
  then
    perform public.video_enqueue_plan(new.project_id);
  end if;

  -- Planning gave up: put the project back where the user can retry it.
  if new.status = 'failed' and old.status <> 'failed'
     and new.kind = 'plan' and new.project_id is not null
  then
    update public.video_projects
       set status = 'analysed',
           status_message = 'Couldn''t plan the reels: ' || left(coalesce(new.error, 'unknown error'), 200)
     where id = new.project_id and status = 'planning';
  end if;
  return new;
end;
$$;

drop trigger if exists video_jobs_chain_plan on public.video_jobs;
create trigger video_jobs_chain_plan after update of status on public.video_jobs
  for each row execute function public.video_jobs_chain_plan();
