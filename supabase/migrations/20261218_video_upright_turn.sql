-- ---------------------------------------------------------------------------
-- AI video editor: keep "which way is up" apart from the file's own flag.
--
-- 20261217_video_rotation reused video_assets.rotation, but that column
-- already holds the rotation flag read from the file (phones), which ingest
-- applies when it makes the preview. The sideways-camera turn now has its own
-- column, `upright_turn`; `rotation` goes back to meaning just the flag.
-- ---------------------------------------------------------------------------

-- The flag can be any value ffprobe reports; don't constrain it.
alter table public.video_assets drop constraint if exists video_assets_rotation_check;

alter table public.video_assets
  add column if not exists upright_turn smallint;   -- degrees clockwise; null = not checked yet

alter table public.video_assets drop constraint if exists video_assets_upright_turn_check;
alter table public.video_assets add constraint video_assets_upright_turn_check
  check (upright_turn is null or upright_turn in (0, 90, 180, 270));

-- Nothing set rotation_source yet (no orient job ever ran), but be safe:
-- any file marked as checked carried its turn in `rotation`.
update public.video_assets
   set upright_turn = coalesce(rotation, 0)
 where rotation_source is not null and upright_turn is null;

create or replace function public.video_rotate_asset(p_asset uuid)
returns smallint
language plpgsql
security definer
set search_path = public
as $$
declare
  a record;
  queued record;
  target smallint;
begin
  select id, project_id, upright_turn into a from public.video_assets where id = p_asset;
  if a.id is null then
    return null;
  end if;
  if exists (select 1 from public.video_jobs
              where dedupe_key = 'orient:' || a.id::text and status = 'running') then
    return null;
  end if;
  select id, payload into queued from public.video_jobs
   where dedupe_key = 'orient:' || a.id::text and status = 'queued'
   for update;
  if queued.id is not null and queued.payload ? 'rotation' then
    target := ((queued.payload ->> 'rotation')::int + 90) % 360;
  else
    target := (coalesce(a.upright_turn, 0) + 90) % 360;
  end if;
  if queued.id is not null then
    update public.video_jobs set payload = jsonb_build_object('rotation', target) where id = queued.id;
  else
    perform public.video_enqueue_job('orient', 'orient:' || a.id::text, a.project_id, a.id, null,
                                     jsonb_build_object('rotation', target));
  end if;
  return target;
end;
$$;

revoke execute on function public.video_rotate_asset(uuid) from public, anon, authenticated;
grant execute on function public.video_rotate_asset(uuid) to service_role;

-- Files analysed before orientation was checked: check them once.
do $$
declare
  r record;
begin
  for r in
    select id, project_id from public.video_assets
     where analysed_at is not null and upright_turn is null and rotation_source is null
       and proxy_path is not null and not archived
  loop
    perform public.video_enqueue_job('orient', 'orient:' || r.id::text, r.project_id, r.id);
  end loop;
end $$;
