-- ---------------------------------------------------------------------------
-- AI video editor: music + beat sync.
--
-- Staff upload tracks they have the rights to use, either for one client or
-- for the whole house library (client_id null). The worker reads each
-- track's tempo and beats (`music` job). A project picks a track, a reel can
-- override it, and when "cut to the beat" is on each cut is nudged onto the
-- nearest beat. The footage's own sound is ducked under the music.
-- ---------------------------------------------------------------------------

create table if not exists public.video_music_tracks (
  id            uuid primary key default gen_random_uuid(),
  client_id     bigint references public.clients(id) on delete cascade,  -- null = house library
  title         text not null check (length(title) between 1 and 120),
  artist        text not null default '',
  mood          text[] not null default '{}',
  rights_note   text not null check (length(rights_note) between 3 and 300),  -- where the licence comes from
  storage_path  text not null unique,                                        -- bucket video-music
  mime_type     text,
  size_bytes    bigint,
  status        text not null default 'uploaded' check (status in ('uploaded', 'ready', 'failed')),
  error         text,
  duration_s    numeric(8,2),
  bpm           numeric(6,2),
  beats         jsonb not null default '[]'::jsonb,   -- beat times in seconds
  start_s       numeric(8,2) not null default 0,      -- where the music gets going (skips a quiet intro)
  active        boolean not null default true,
  uploaded_by   uuid,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists video_music_tracks_client_idx on public.video_music_tracks (client_id, created_at desc);

drop trigger if exists video_music_tracks_touch on public.video_music_tracks;
create trigger video_music_tracks_touch before update on public.video_music_tracks
  for each row execute function public.video_touch_updated_at();

alter table public.video_music_tracks enable row level security;
drop policy if exists video_music_tracks_staff_all on public.video_music_tracks;
create policy video_music_tracks_staff_all on public.video_music_tracks
  for all to authenticated using (public.video_is_staff()) with check (public.video_is_staff());

-- Project-level music choice. Reels can override in settings.music.
alter table public.video_projects
  add column if not exists music_track_id uuid references public.video_music_tracks(id) on delete set null,
  add column if not exists beat_sync      boolean not null default true,
  add column if not exists music_volume   numeric(3,2) not null default 0.8;

alter table public.video_projects drop constraint if exists video_projects_music_volume_check;
alter table public.video_projects add constraint video_projects_music_volume_check
  check (music_volume between 0 and 1.5);

-- New job kind.
alter table public.video_jobs drop constraint if exists video_jobs_kind_check;
alter table public.video_jobs add constraint video_jobs_kind_check
  check (kind in ('ingest', 'analyse', 'match', 'plan', 'edit', 'render', 'export', 'purge_original', 'music'));

-- New track (or a retry) → analyse it.
create or replace function public.video_music_enqueue()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' or (new.status = 'uploaded' and old.status is distinct from 'uploaded') then
    perform public.video_enqueue_job('music', 'music:' || new.id::text, null, null, null,
                                     jsonb_build_object('track_id', new.id));
  end if;
  return new;
end;
$$;

revoke execute on function public.video_music_enqueue() from public, anon, authenticated;

drop trigger if exists video_music_tracks_enqueue on public.video_music_tracks;
create trigger video_music_tracks_enqueue after insert or update of status on public.video_music_tracks
  for each row execute function public.video_music_enqueue();

-- ── Storage: private music bucket (staff only) ──────────────────────────────

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('video-music', 'video-music', false, 209715200,
        array['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mp4', 'audio/x-m4a',
              'audio/aac', 'audio/flac', 'audio/x-flac', 'audio/ogg'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists video_music_staff_insert on storage.objects;
create policy video_music_staff_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'video-music' and public.video_is_staff());

drop policy if exists video_music_staff_select on storage.objects;
create policy video_music_staff_select on storage.objects
  for select to authenticated
  using (bucket_id = 'video-music' and public.video_is_staff());

drop policy if exists video_music_staff_delete on storage.objects;
create policy video_music_staff_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'video-music' and public.video_is_staff());
