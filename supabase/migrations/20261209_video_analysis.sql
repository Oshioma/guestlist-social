-- ---------------------------------------------------------------------------
-- AI video editor — footage analysis + brief matching.
--
-- Pipeline (all jobs run on the Modal worker, chained here in the DB so the
-- chain survives worker restarts):
--   ingest (per file)  → analyse (per file): shots, stability, sharpness,
--                         exposure, audio, keyframes, Gemini descriptions
--   all files analysed → match (per project): Claude scores every segment
--                         against the brief + brand, finds missing shots
-- Editing the brief re-queues `match` only (segment analysis is reused).
-- ---------------------------------------------------------------------------

-- New job kind + project status.
alter table public.video_jobs drop constraint if exists video_jobs_kind_check;
alter table public.video_jobs add constraint video_jobs_kind_check
  check (kind in ('ingest', 'analyse', 'match', 'plan', 'render', 'purge_original'));

alter table public.video_projects drop constraint if exists video_projects_status_check;
alter table public.video_projects add constraint video_projects_status_check
  check (status in ('draft', 'analysing', 'analysed', 'planning', 'plan_ready',
                    'generating', 'ready', 'failed', 'archived'));

-- Project-level analysis report: stats, parsed brief, missing shots, costs.
-- brief_version is bumped by the app whenever the brief changes; a match job
-- only saves its results if the version is unchanged since it started, so a
-- slow, stale run can never overwrite a newer one.
alter table public.video_projects
  add column if not exists analysis jsonb not null default '{}'::jsonb,
  add column if not exists brief_version integer not null default 1;

alter table public.video_assets
  add column if not exists analysed_at timestamptz;

alter table public.video_segments
  add column if not exists shot_index integer,
  add column if not exists thumbnail_path text,          -- bucket video-derived
  add column if not exists flags text[] not null default '{}', -- shaky, dark, soft_focus, …
  add column if not exists fixable text[] not null default '{}'; -- stabilise, brighten, sharpen

alter table public.video_segment_matches
  add column if not exists avoid_hit boolean not null default false,
  add column if not exists updated_at timestamptz not null default now();

create index if not exists video_segment_matches_project_idx
  on public.video_segment_matches (project_id, score_relevance desc);

-- ── Chaining ────────────────────────────────────────────────────────────────

-- Queue the brief-matching job for a project (deduped while active).
create or replace function public.video_enqueue_match(p_project uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v integer;
begin
  -- Dedupe per brief version: a running match for an older brief doesn't
  -- block a fresh one for the new brief.
  select brief_version into v from public.video_projects where id = p_project;
  if v is null then
    return;
  end if;
  perform public.video_enqueue_job('match', 'match:' || p_project::text || ':' || v, p_project);
end;
$$;

revoke execute on function public.video_enqueue_match(uuid) from public, anon, authenticated;
grant execute on function public.video_enqueue_match(uuid) to service_role;

-- When a job finishes, start the next step:
--   ingest done  → analyse that file
--   analyse done → if nothing else for the project is still ingesting or
--                  analysing, queue match
create or replace function public.video_jobs_chain()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status <> 'done' or old.status = 'done' then
    return new;
  end if;

  if new.kind = 'ingest' and new.asset_id is not null then
    perform public.video_enqueue_job('analyse', 'analyse:' || new.asset_id::text,
                                     new.project_id, new.asset_id);
    if new.project_id is not null then
      update public.video_projects
         set status = 'analysing', status_message = null
       where id = new.project_id and status in ('draft', 'analysed', 'failed');
    end if;
  elsif new.kind = 'analyse' and new.project_id is not null then
    if not exists (
      select 1 from public.video_jobs j
       where j.project_id = new.project_id
         and j.id <> new.id
         and j.kind in ('ingest', 'analyse')
         and j.status in ('queued', 'running')
    ) then
      perform public.video_enqueue_match(new.project_id);
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists video_jobs_chain on public.video_jobs;
create trigger video_jobs_chain after update of status on public.video_jobs
  for each row execute function public.video_jobs_chain();

-- A file that failed ingest/analysis permanently mustn't block matching for
-- the rest of the project: when the last pending job fails, match anyway.
create or replace function public.video_jobs_chain_on_fail()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'failed' and old.status <> 'failed'
     and new.kind in ('ingest', 'analyse') and new.project_id is not null
     and not exists (
       select 1 from public.video_jobs j
        where j.project_id = new.project_id and j.id <> new.id
          and j.kind in ('ingest', 'analyse') and j.status in ('queued', 'running'))
     and exists (
       select 1 from public.video_assets a
        where a.project_id = new.project_id and a.analysed_at is not null)
  then
    perform public.video_enqueue_match(new.project_id);
  end if;
  return new;
end;
$$;

drop trigger if exists video_jobs_chain_on_fail on public.video_jobs;
create trigger video_jobs_chain_on_fail after update of status on public.video_jobs
  for each row execute function public.video_jobs_chain_on_fail();
