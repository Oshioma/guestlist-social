-- ---------------------------------------------------------------------------
-- AI video editor: captions.
--
-- Speech in each footage file is transcribed once (`transcribe` job, queued
-- after analysis for files that have sound) with word timings. Corrections
-- are saved on the file's transcript, so they survive trims and apply to
-- every reel that uses the same words. Reels burn the captions in, in the
-- chosen style, and get an .srt file for platforms' own captions.
-- ---------------------------------------------------------------------------

alter table public.video_assets
  add column if not exists transcript      jsonb,          -- {model, language, words: [{w, s, e, p}], edited_at}
  add column if not exists transcribed_at  timestamptz;

alter table public.video_projects
  add column if not exists captions       boolean not null default false,
  add column if not exists caption_style  text not null default 'bold';

alter table public.video_projects drop constraint if exists video_projects_caption_style_check;
alter table public.video_projects add constraint video_projects_caption_style_check
  check (caption_style in ('bold', 'karaoke', 'boxed', 'minimal'));

alter table public.video_reels
  add column if not exists captions_path text;   -- .srt in bucket video-derived

alter table public.video_jobs drop constraint if exists video_jobs_kind_check;
alter table public.video_jobs add constraint video_jobs_kind_check
  check (kind in ('ingest', 'analyse', 'match', 'plan', 'edit', 'render', 'export', 'purge_original', 'music',
                  'transcribe'));

-- Analysis finished for a file with sound → transcribe it.
create or replace function public.video_jobs_chain_transcribe()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'done' and old.status <> 'done' and new.kind = 'analyse' and new.asset_id is not null
     and exists (select 1 from public.video_assets a
                  where a.id = new.asset_id and a.has_audio and a.transcribed_at is null) then
    perform public.video_enqueue_job('transcribe', 'transcribe:' || new.asset_id::text,
                                     new.project_id, new.asset_id);
  end if;
  return new;
end;
$$;

revoke execute on function public.video_jobs_chain_transcribe() from public, anon, authenticated;

drop trigger if exists video_jobs_chain_transcribe on public.video_jobs;
create trigger video_jobs_chain_transcribe after update of status on public.video_jobs
  for each row execute function public.video_jobs_chain_transcribe();
