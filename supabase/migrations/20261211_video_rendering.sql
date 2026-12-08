-- ---------------------------------------------------------------------------
-- AI video editor: rendering + export.
--
--   plan done, no approval needed      → render every reel
--   "Approve & make reels" (app)       → render every reel
--   render (per reel, per version)     → MP4 in video-derived
--   last reel finished                 → project ready + export (ZIP of all
--                                        reels + footage usage report)
-- Each re-render bumps video_reels.version; the job carries the version and
-- the worker discards its output if the reel changed meanwhile.
-- ---------------------------------------------------------------------------

alter table public.video_jobs drop constraint if exists video_jobs_kind_check;
alter table public.video_jobs add constraint video_jobs_kind_check
  check (kind in ('ingest', 'analyse', 'match', 'plan', 'render', 'export', 'purge_original'));

alter table public.video_projects
  add column if not exists export_path text,          -- bucket video-derived (ZIP)
  add column if not exists export_at   timestamptz;

alter table public.video_reels
  add column if not exists rendered_at timestamptz,
  add column if not exists rendered_version integer;  -- version the render_path shows

-- Queue a render of a reel's current version.
create or replace function public.video_enqueue_render(p_reel uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
begin
  select id, project_id, version into r from public.video_reels where id = p_reel;
  if r.id is null then
    return;
  end if;
  perform public.video_enqueue_job('render', 'render:' || r.id::text || ':' || r.version,
                                   r.project_id, null, r.id, jsonb_build_object('version', r.version));
  update public.video_reels set status = 'queued', error = null where id = r.id;
end;
$$;

-- Queue every reel that isn't already made (or being made) at its version.
create or replace function public.video_enqueue_project_renders(p_project uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  n integer := 0;
begin
  for r in
    select id from public.video_reels
     where project_id = p_project
       and status in ('planned', 'failed')
     order by position
  loop
    perform public.video_enqueue_render(r.id);
    n := n + 1;
  end loop;
  if n > 0 then
    update public.video_projects
       set status = 'generating', status_message = 'Making your reels'
     where id = p_project;
  end if;
  return n;
end;
$$;

revoke execute on function public.video_enqueue_render(uuid) from public, anon, authenticated;
revoke execute on function public.video_enqueue_project_renders(uuid) from public, anon, authenticated;
grant execute on function public.video_enqueue_render(uuid) to service_role;
grant execute on function public.video_enqueue_project_renders(uuid) to service_role;

-- Settle the project once no reel is waiting: ready (+ export) or failed.
create or replace function public.video_settle_project(p_project uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  pending integer;
  ready integer;
  failed integer;
begin
  select count(*) filter (where status in ('queued', 'rendering')),
         count(*) filter (where status = 'ready'),
         count(*) filter (where status = 'failed')
    into pending, ready, failed
    from public.video_reels where project_id = p_project;
  if pending > 0 then
    return;
  end if;
  if ready > 0 then
    update public.video_projects
       set status = 'ready',
           status_message = ready || ' reel' || case when ready = 1 then '' else 's' end || ' ready'
                            || case when failed > 0 then ' · ' || failed || ' couldn''t be made' else '' end
     where id = p_project and status = 'generating';
    perform public.video_enqueue_job('export', 'export:' || p_project::text, p_project);
  elsif failed > 0 then
    update public.video_projects
       set status = 'failed', status_message = 'The reels couldn''t be made. See each reel for why.'
     where id = p_project and status = 'generating';
  end if;
end;
$$;

revoke execute on function public.video_settle_project(uuid) from public, anon, authenticated;

create or replace function public.video_jobs_chain_render()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = old.status then
    return new;
  end if;

  -- Plan ready and no approval step → make the reels straight away.
  if new.status = 'done' and new.kind = 'plan' and new.project_id is not null
     and exists (select 1 from public.video_projects p
                  where p.id = new.project_id and not p.approve_plan_first and p.status = 'plan_ready')
  then
    perform public.video_enqueue_project_renders(new.project_id);
  end if;

  -- A render gave up: mark the reel, with the reason.
  if new.status = 'failed' and new.kind = 'render' and new.reel_id is not null then
    update public.video_reels
       set status = 'failed', error = coalesce(new.message, 'Rendering failed')
     where id = new.reel_id
       and version = coalesce((new.payload->>'version')::integer, version);
  end if;

  if new.status in ('done', 'failed') and new.kind = 'render' and new.project_id is not null then
    perform public.video_settle_project(new.project_id);
  end if;
  return new;
end;
$$;

drop trigger if exists video_jobs_chain_render on public.video_jobs;
create trigger video_jobs_chain_render after update of status on public.video_jobs
  for each row execute function public.video_jobs_chain_render();

-- ── Hardening (Supabase security advisor) ──────────────────────────────────
-- Trigger functions are never meant to be called over the API.
revoke execute on function public.video_assets_enqueue_ingest() from public, anon, authenticated;
revoke execute on function public.video_jobs_chain() from public, anon, authenticated;
revoke execute on function public.video_jobs_chain_on_fail() from public, anon, authenticated;
revoke execute on function public.video_jobs_chain_plan() from public, anon, authenticated;
revoke execute on function public.video_jobs_chain_render() from public, anon, authenticated;
alter function public.video_touch_updated_at() set search_path = public;
