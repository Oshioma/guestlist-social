-- Background removal and replacement, per shot.
--
-- video_edit_decisions.background:
--   { mode: "blur" | "colour" | "image",
--     colour: "#RRGGBB", image_path: "<client>/backgrounds/<file>" (video-brand),
--     matte: { key, path, preview_path, status: "working"|"ready"|"failed", error, at } }
-- Empty object = keep the original background.
--
-- A "matte" job (one per shot) cuts the subject out on a GPU worker and saves
-- the cut-out (a black-and-white video, video-derived) plus a preview still.
-- The cut-out is keyed by the footage and trim, so changing only the colour
-- or picture re-uses it; renders composite it in.

alter table public.video_edit_decisions
  add column if not exists background jsonb not null default '{}'::jsonb
    check (jsonb_typeof(background) = 'object');

alter table public.video_jobs drop constraint if exists video_jobs_kind_check;
alter table public.video_jobs add constraint video_jobs_kind_check
  check (kind in ('ingest', 'analyse', 'match', 'plan', 'edit', 'render', 'export', 'purge_original', 'music',
                  'transcribe', 'orient', 'trends', 'matte'));

-- GPU time for cut-outs, on the running-costs page (Modal L4, per second).
insert into public.video_cost_rates (key, label, usd, unit, sort) values
  ('ai:gpu:*:request', 'Modal: GPU (background cut-outs)', 0.000222, 'per GPU-second', 32)
on conflict (key) do nothing;

-- Queue a cut-out for one shot (staff, through the app's service role).
create or replace function public.video_enqueue_matte(p_decision uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
begin
  select d.id, d.reel_id, rl.project_id into r
    from public.video_edit_decisions d join public.video_reels rl on rl.id = d.reel_id
   where d.id = p_decision;
  if r.id is null then
    return;
  end if;
  perform public.video_enqueue_job('matte', 'matte:' || p_decision::text, r.project_id, null, r.reel_id,
                                   jsonb_build_object('decision_id', p_decision));
end;
$$;

revoke execute on function public.video_enqueue_matte(uuid) from public, anon, authenticated;
grant execute on function public.video_enqueue_matte(uuid) to service_role;
