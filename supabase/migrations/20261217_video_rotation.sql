-- ---------------------------------------------------------------------------
-- AI video editor: which way is up.
--
-- Many cameras (Canon, Sony…) write no rotation flag when held vertically,
-- so the file is landscape and the picture is sideways. Analysis now works
-- out how far to turn each file (`rotation`, degrees clockwise) and every
-- step after it (thumbnails, descriptions, framing, render) uses the upright
-- picture. A person can override it ("Rotate"), which runs an `orient` job:
-- turn the thumbnails, reset the auto framing, re-make reels using the file.
-- ---------------------------------------------------------------------------

alter table public.video_assets
  add column if not exists rotation        smallint,   -- null = not checked yet
  add column if not exists rotation_source text;       -- 'auto' | 'manual'

alter table public.video_assets drop constraint if exists video_assets_rotation_check;
alter table public.video_assets add constraint video_assets_rotation_check
  check (rotation is null or rotation in (0, 90, 180, 270));
alter table public.video_assets drop constraint if exists video_assets_rotation_source_check;
alter table public.video_assets add constraint video_assets_rotation_source_check
  check (rotation_source is null or rotation_source in ('auto', 'manual'));

alter table public.video_jobs drop constraint if exists video_jobs_kind_check;
alter table public.video_jobs add constraint video_jobs_kind_check
  check (kind in ('ingest', 'analyse', 'match', 'plan', 'edit', 'render', 'export', 'purge_original', 'music',
                  'transcribe', 'orient'));

-- "Rotate" pressed: turn the file another 90° clockwise. Presses while the
-- turn is still waiting stack up on the queued job; returns the new rotation,
-- or null when a turn is already being applied (try again in a moment).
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
  select id, project_id, rotation into a from public.video_assets where id = p_asset;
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
    target := (coalesce(a.rotation, 0) + 90) % 360;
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

-- Files analysed before this existed: check them once (no payload = detect).
do $$
declare
  r record;
begin
  for r in
    select id, project_id from public.video_assets
     where analysed_at is not null and rotation is null and rotation_source is null
       and proxy_path is not null and not archived
  loop
    perform public.video_enqueue_job('orient', 'orient:' || r.id::text, r.project_id, r.id);
  end loop;
end $$;
