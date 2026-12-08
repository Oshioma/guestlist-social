-- ---------------------------------------------------------------------------
-- AI video editor: reel editor + "tell the AI what to change".
--
-- Manual edits (trim, reorder, replace, lock, sound, framing, fixes) are
-- plain row updates on video_edit_decisions (staff RLS). Natural-language
-- instructions run as an `edit` job on the worker: Claude rewrites the shot
-- list, locked shots are kept exactly, then the reel is re-made.
-- ---------------------------------------------------------------------------

alter table public.video_jobs drop constraint if exists video_jobs_kind_check;
alter table public.video_jobs add constraint video_jobs_kind_check
  check (kind in ('ingest', 'analyse', 'match', 'plan', 'edit', 'render', 'export', 'purge_original'));

-- One instruction at a time per reel.
create or replace function public.video_enqueue_edit(p_reel uuid, p_instruction text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
begin
  select id, project_id into r from public.video_reels where id = p_reel;
  if r.id is null then
    return;
  end if;
  perform public.video_enqueue_job('edit', 'edit:' || r.id::text, r.project_id, null, r.id,
                                   jsonb_build_object('instruction', left(coalesce(p_instruction, ''), 1000)));
end;
$$;

revoke execute on function public.video_enqueue_edit(uuid, text) from public, anon, authenticated;
grant execute on function public.video_enqueue_edit(uuid, text) to service_role;
