-- ---------------------------------------------------------------------------
-- AI Video Editor (guestlistsocial.com/video) — foundation schema.
--
-- Staff-only in v1: every table below is readable/writable only by agency
-- staff (a user_roles row). The Python worker on Modal uses the service role,
-- which bypasses RLS.
--
-- Non-destructive by design: originals in the `video-originals` bucket are
-- never rewritten. Everything the pipeline produces (proxies, thumbnails,
-- renders) goes to `video-derived`. Each reel is an edit decision list
-- (video_edit_decisions) that FFmpeg renders from.
--
-- Jobs: a Postgres queue (video_jobs) + Supabase cron. Every minute, if work
-- is queued, pg_net pokes the worker's dispatch URL; the worker claims jobs
-- with video_claim_jobs() (SKIP LOCKED, so no job runs twice) and stale
-- "running" jobs are reclaimed. Configure once in the SQL editor:
--
--   update public.cron_runtime_config set value = 'https://<modal dispatch url>'
--    where key = 'video_worker_url';
--   update public.cron_runtime_config set value = '<VIDEO_WORKER_SECRET>'
--    where key = 'video_worker_secret';
--
-- Until both are set, dispatch is a silent no-op (jobs simply wait).
--
-- Retention: originals are kept 90 days (video_assets.retain_until). The app
-- warns 14 days ahead with a "download a backup / keep longer" prompt; a daily
-- cron queues purge jobs for originals past their date. Proxies, analysis and
-- finished reels are kept.
-- ---------------------------------------------------------------------------

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ── Helper: is the caller agency staff? ─────────────────────────────────────

create or replace function public.video_is_staff()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.user_roles where user_id = auth.uid());
$$;

revoke execute on function public.video_is_staff() from public, anon;
grant execute on function public.video_is_staff() to authenticated;

create or replace function public.video_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ── Per-client video brand settings (kept small on purpose) ─────────────────

create table if not exists public.video_client_settings (
  client_id           bigint primary key references public.clients(id) on delete cascade,
  tone                text[] not null default '{}',     -- e.g. {premium, natural}
  editing_notes       text not null default '',          -- free-text visual preferences
  avoid_notes         text not null default '',          -- standing exclusions
  default_aspect      text not null default '9:16'
                        check (default_aspect in ('9:16', '1:1', '16:9')),
  default_duration_s  integer check (default_duration_s between 5 and 600),
  keep_natural_audio  boolean not null default true,
  -- Learned preferences (written by the app from user feedback; reviewable
  -- and resettable per client — never shared across clients).
  learned             jsonb not null default '{}'::jsonb,
  updated_at          timestamptz not null default now()
);

drop trigger if exists video_client_settings_touch on public.video_client_settings;
create trigger video_client_settings_touch before update on public.video_client_settings
  for each row execute function public.video_touch_updated_at();

-- ── Style presets ("current trends", curated by staff) ──────────────────────

create table if not exists public.video_style_presets (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  description  text not null default '',
  pace         text not null default 'medium' check (pace in ('slow', 'medium', 'fast')),
  avg_shot_s   numeric(4,1) not null default 2.5 check (avg_shot_s > 0),
  example_url  text,
  is_trend     boolean not null default false,
  active       boolean not null default true,
  sort_order   integer not null default 0,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

drop trigger if exists video_style_presets_touch on public.video_style_presets;
create trigger video_style_presets_touch before update on public.video_style_presets
  for each row execute function public.video_touch_updated_at();

insert into public.video_style_presets (name, description, pace, avg_shot_s, sort_order)
select * from (values
  ('Let AI choose',          'Picks the pace and feel from the brief and the footage.', 'medium', 2.5, 0),
  ('Fast & energetic',       'Quick cuts, punchy opening, lots of movement.',            'fast',   1.2, 1),
  ('Cinematic & polished',   'Longer, smoother shots with a considered rhythm.',          'slow',   3.5, 2),
  ('Natural & authentic',    'Real moments, original sound, minimal styling.',            'medium', 2.8, 3),
  ('Lifestyle storytelling', 'A small story with a beginning, middle and end.',           'medium', 2.5, 4),
  ('Clean & minimal',        'Few, well-framed shots. Lots of breathing room.',           'slow',   3.0, 5)
) as v(name, description, pace, avg_shot_s, sort_order)
where not exists (select 1 from public.video_style_presets);

-- ── Projects ────────────────────────────────────────────────────────────────

create table if not exists public.video_projects (
  id                  uuid primary key default gen_random_uuid(),
  client_id           bigint not null references public.clients(id) on delete cascade,
  name                text not null check (length(trim(name)) > 0),
  objective           text,
  brief               text not null default '',  -- "What content are we looking for?"
  must_have           text not null default '',
  avoid               text not null default '',
  key_messages        text not null default '',
  audience            text not null default '',
  call_to_action      text not null default '',
  extra_notes         text not null default '',
  -- Video settings. NULL = "let AI decide".
  reel_count          integer check (reel_count between 1 and 20),
  reel_duration_s     integer check (reel_duration_s between 5 and 600),
  aspect_ratio        text not null default '9:16' check (aspect_ratio in ('9:16', '1:1', '16:9')),
  style_preset_id     uuid references public.video_style_presets(id) on delete set null,
  allow_reuse         boolean not null default false,
  approve_plan_first  boolean not null default false,
  status              text not null default 'draft'
                        check (status in ('draft', 'analysing', 'planning', 'plan_ready',
                                          'generating', 'ready', 'failed', 'archived')),
  status_message      text,
  created_by          uuid references auth.users(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists video_projects_client_idx on public.video_projects (client_id, created_at desc);

drop trigger if exists video_projects_touch on public.video_projects;
create trigger video_projects_touch before update on public.video_projects
  for each row execute function public.video_touch_updated_at();

-- ── Assets (uploaded originals) ─────────────────────────────────────────────

create table if not exists public.video_assets (
  id                  uuid primary key default gen_random_uuid(),
  client_id           bigint not null references public.clients(id) on delete cascade,
  project_id          uuid references public.video_projects(id) on delete set null,
  storage_path        text not null unique,          -- in bucket video-originals
  original_filename   text not null,
  size_bytes          bigint not null check (size_bytes > 0),
  mime_type           text,
  status              text not null default 'uploaded'
                        check (status in ('uploaded', 'processing', 'ready', 'failed')),
  error               text,
  -- Technical metadata (ffprobe)
  duration_s          numeric(10,3),
  width               integer,
  height              integer,
  fps                 numeric(7,3),
  video_codec         text,
  audio_codec         text,
  has_audio           boolean,
  rotation            integer,
  metadata            jsonb not null default '{}'::jsonb,
  -- Derived files (bucket video-derived)
  proxy_path          text,
  thumbnail_path      text,
  -- Library
  ai_summary          text,
  categories          text[] not null default '{}',
  archived            boolean not null default false,
  exclude_from_ai     boolean not null default false, -- never auto-select unless permitted
  -- Retention of the ORIGINAL file (proxies/analysis survive)
  retain_until        timestamptz not null default (now() + interval '90 days'),
  original_deleted_at timestamptz,
  uploaded_by         uuid references auth.users(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists video_assets_project_idx on public.video_assets (project_id, created_at);
create index if not exists video_assets_client_idx on public.video_assets (client_id, created_at desc);
create index if not exists video_assets_retention_idx on public.video_assets (retain_until)
  where original_deleted_at is null;

drop trigger if exists video_assets_touch on public.video_assets;
create trigger video_assets_touch before update on public.video_assets
  for each row execute function public.video_touch_updated_at();

-- ── Analysed segments (one asset → many timestamped segments) ───────────────

create table if not exists public.video_segments (
  id                uuid primary key default gen_random_uuid(),
  asset_id          uuid not null references public.video_assets(id) on delete cascade,
  start_s           numeric(10,3) not null,
  end_s             numeric(10,3) not null,
  description       text,
  subjects          text[] not null default '{}',
  categories        text[] not null default '{}',
  shot_type         text,                           -- wide / medium / close-up
  -- Raw technical measurements (sharpness, shake, exposure, blur, audio …)
  technical         jsonb not null default '{}'::jsonb,
  -- Separate scores, 0..1 — never collapsed into one number.
  score_technical   real,
  score_interest    real,
  usable            boolean,
  unusable_reason   text,
  ai_confidence     real,
  embedding         real[],                         -- for similarity / repetition
  created_at        timestamptz not null default now(),
  check (end_s > start_s)
);

create index if not exists video_segments_asset_idx on public.video_segments (asset_id, start_s);

-- Brief-specific scores live per project (the same segment can be reused in a
-- later project with a different brief).
create table if not exists public.video_segment_matches (
  project_id        uuid not null references public.video_projects(id) on delete cascade,
  segment_id        uuid not null references public.video_segments(id) on delete cascade,
  score_relevance   real,
  score_brand       real,
  score_similarity  real,
  matched_must_have text[] not null default '{}',
  category          text,
  rationale         text,
  primary key (project_id, segment_id)
);

-- ── Generated reels + edit decision lists ───────────────────────────────────

create table if not exists public.video_reels (
  id                  uuid primary key default gen_random_uuid(),
  project_id          uuid not null references public.video_projects(id) on delete cascade,
  position            integer not null default 0,
  title               text not null default '',
  theme               text not null default '',
  purpose             text not null default '',
  target_duration_s   integer,
  aspect_ratio        text not null default '9:16' check (aspect_ratio in ('9:16', '1:1', '16:9')),
  settings            jsonb not null default '{}'::jsonb, -- audio, text, export settings
  status              text not null default 'planned'
                        check (status in ('planned', 'queued', 'rendering', 'ready', 'failed')),
  error               text,
  render_path         text,                       -- bucket video-derived
  thumbnail_path      text,
  duration_s          numeric(10,3),
  version             integer not null default 1,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists video_reels_project_idx on public.video_reels (project_id, position);

drop trigger if exists video_reels_touch on public.video_reels;
create trigger video_reels_touch before update on public.video_reels
  for each row execute function public.video_touch_updated_at();

create table if not exists public.video_edit_decisions (
  id            uuid primary key default gen_random_uuid(),
  reel_id       uuid not null references public.video_reels(id) on delete cascade,
  position      integer not null,
  segment_id    uuid references public.video_segments(id) on delete set null,
  asset_id      uuid not null references public.video_assets(id) on delete restrict,
  src_start_s   numeric(10,3) not null,
  src_end_s     numeric(10,3) not null,
  crop          jsonb not null default '{}'::jsonb,       -- reframing (x, y, w, h or track)
  audio         jsonb not null default '{}'::jsonb,       -- mute, gain, fades
  transition    jsonb not null default '{}'::jsonb,
  text_overlay  jsonb,
  enhance       jsonb not null default '{}'::jsonb,       -- stabilise / brighten / sharpen
  locked        boolean not null default false,
  created_at    timestamptz not null default now(),
  check (src_end_s > src_start_s)
);

create index if not exists video_edit_decisions_reel_idx on public.video_edit_decisions (reel_id, position);
create index if not exists video_edit_decisions_asset_idx on public.video_edit_decisions (asset_id);

-- Footage usage is derived from the edit lists, so it can never drift.
create or replace view public.video_footage_usage
with (security_invoker = true)
as
select d.asset_id,
       d.segment_id,
       d.reel_id,
       r.project_id,
       d.src_start_s,
       d.src_end_s,
       r.status as reel_status
from public.video_edit_decisions d
join public.video_reels r on r.id = d.reel_id;

-- ── User feedback (feeds per-client learned preferences) ────────────────────

create table if not exists public.video_feedback (
  id             uuid primary key default gen_random_uuid(),
  client_id      bigint not null references public.clients(id) on delete cascade,
  project_id     uuid references public.video_projects(id) on delete set null,
  reel_id        uuid references public.video_reels(id) on delete set null,
  segment_id     uuid references public.video_segments(id) on delete set null,
  action         text not null,   -- trimmed / removed / replaced / reordered / locked / instruction
  feedback_type  text not null default 'edit',
  detail         jsonb not null default '{}'::jsonb,
  created_by     uuid references auth.users(id) on delete set null,
  created_at     timestamptz not null default now()
);

create index if not exists video_feedback_client_idx on public.video_feedback (client_id, created_at desc);

-- ── Job queue ───────────────────────────────────────────────────────────────

create table if not exists public.video_jobs (
  id            uuid primary key default gen_random_uuid(),
  kind          text not null check (kind in ('ingest', 'analyse', 'plan', 'render', 'purge_original')),
  project_id    uuid references public.video_projects(id) on delete cascade,
  asset_id      uuid references public.video_assets(id) on delete cascade,
  reel_id       uuid references public.video_reels(id) on delete cascade,
  payload       jsonb not null default '{}'::jsonb,
  status        text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  attempts      integer not null default 0,
  max_attempts  integer not null default 3,
  run_after     timestamptz not null default now(),
  locked_at     timestamptz,
  locked_by     text,
  progress      integer not null default 0 check (progress between 0 and 100),
  message       text,
  error         text,
  -- Same dedupe key can't be queued/running twice (prevents duplicate work).
  dedupe_key    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create unique index if not exists video_jobs_dedupe_active
  on public.video_jobs (dedupe_key) where status in ('queued', 'running');
create index if not exists video_jobs_pending_idx on public.video_jobs (run_after) where status = 'queued';
create index if not exists video_jobs_project_idx on public.video_jobs (project_id, created_at desc);

drop trigger if exists video_jobs_touch on public.video_jobs;
create trigger video_jobs_touch before update on public.video_jobs
  for each row execute function public.video_touch_updated_at();

-- Enqueue a job, ignoring a duplicate that's already queued/running.
create or replace function public.video_enqueue_job(
  p_kind text, p_dedupe text, p_project uuid default null, p_asset uuid default null,
  p_reel uuid default null, p_payload jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.video_jobs (kind, dedupe_key, project_id, asset_id, reel_id, payload)
  values (p_kind, p_dedupe, p_project, p_asset, p_reel, coalesce(p_payload, '{}'::jsonb))
  on conflict (dedupe_key) where status in ('queued', 'running') do nothing;
end;
$$;

revoke execute on function public.video_enqueue_job(text, text, uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.video_enqueue_job(text, text, uuid, uuid, uuid, jsonb) to service_role;

-- New upload → ingest job (metadata, validation, thumbnail, preview proxy).
create or replace function public.video_assets_enqueue_ingest()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.video_enqueue_job('ingest', 'ingest:' || new.id::text, new.project_id, new.id);
  return new;
end;
$$;

drop trigger if exists video_assets_ingest on public.video_assets;
create trigger video_assets_ingest after insert on public.video_assets
  for each row execute function public.video_assets_enqueue_ingest();

-- Worker claims up to p_limit jobs atomically. Also reclaims jobs whose
-- worker died (running with a lock older than p_stale_minutes).
create or replace function public.video_claim_jobs(
  p_worker text, p_kinds text[], p_limit integer default 1, p_stale_minutes integer default 30
) returns setof public.video_jobs
language plpgsql
security definer
set search_path = public
as $$
begin
  -- Stale running jobs: back to the queue (or failed once out of attempts).
  update public.video_jobs
     set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
         error = coalesce(error, 'The worker stopped before finishing.'),
         locked_at = null, locked_by = null
   where status = 'running'
     and locked_at < now() - make_interval(mins => p_stale_minutes);

  return query
  update public.video_jobs j
     set status = 'running', locked_at = now(), locked_by = p_worker,
         attempts = j.attempts + 1, error = null
   where j.id in (
     select id from public.video_jobs
      where status = 'queued' and run_after <= now() and kind = any (p_kinds)
      order by run_after
      limit greatest(p_limit, 1)
      for update skip locked
   )
  returning j.*;
end;
$$;

revoke execute on function public.video_claim_jobs(text, text[], integer, integer) from public, anon, authenticated;
-- The Modal worker calls this with the service-role key.
grant execute on function public.video_claim_jobs(text, text[], integer, integer) to service_role;

-- ── RLS: staff only ─────────────────────────────────────────────────────────

do $$
declare
  t text;
begin
  foreach t in array array[
    'video_client_settings', 'video_style_presets', 'video_projects', 'video_assets',
    'video_segments', 'video_segment_matches', 'video_reels', 'video_edit_decisions',
    'video_feedback', 'video_jobs'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_staff_all', t);
    execute format(
      'create policy %I on public.%I for all to authenticated using (public.video_is_staff()) with check (public.video_is_staff())',
      t || '_staff_all', t);
  end loop;
end $$;

-- Jobs are written by the system (trigger / service role); staff only read them.
drop policy if exists video_jobs_staff_all on public.video_jobs;
drop policy if exists video_jobs_staff_read on public.video_jobs;
create policy video_jobs_staff_read on public.video_jobs
  for select to authenticated using (public.video_is_staff());

-- ── Storage buckets (private) ───────────────────────────────────────────────
-- NOTE: the per-bucket limit can't exceed the project's global upload limit
-- (Storage → Settings in the Supabase dashboard). Raise that to at least
-- 10 GB for raw camera footage.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('video-originals', 'video-originals', false, 10737418240,
        array['video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

insert into storage.buckets (id, name, public, file_size_limit)
values ('video-derived', 'video-derived', false, 5368709120)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;

drop policy if exists video_originals_staff_insert on storage.objects;
create policy video_originals_staff_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'video-originals' and public.video_is_staff());

drop policy if exists video_originals_staff_select on storage.objects;
create policy video_originals_staff_select on storage.objects
  for select to authenticated
  using (bucket_id in ('video-originals', 'video-derived') and public.video_is_staff());

drop policy if exists video_originals_staff_delete on storage.objects;
create policy video_originals_staff_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'video-originals' and public.video_is_staff());

-- ── Supabase cron: dispatch + retention ─────────────────────────────────────

insert into public.cron_runtime_config (key, value)
values ('video_worker_url', ''), ('video_worker_secret', '')
on conflict (key) do nothing;

create or replace function public.video_dispatch()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  url    text;
  secret text;
begin
  if not exists (
    select 1 from public.video_jobs
     where (status = 'queued' and run_after <= now())
        or (status = 'running' and locked_at < now() - interval '30 minutes')
  ) then
    return;
  end if;
  select value into url    from public.cron_runtime_config where key = 'video_worker_url';
  select value into secret from public.cron_runtime_config where key = 'video_worker_secret';
  if url is null or url = '' or secret is null or secret = '' then
    return; -- not configured yet: jobs wait
  end if;
  perform net.http_post(
    url := url,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Authorization', 'Bearer ' || secret,
                                  'Content-Type', 'application/json'),
    timeout_milliseconds := 10000
  );
end;
$$;

revoke execute on function public.video_dispatch() from public, anon, authenticated;

-- Originals past retain_until → purge job (the worker deletes the storage
-- object through the Storage API; deleting storage.objects rows in SQL would
-- orphan the file). Old finished jobs are tidied up too.
create or replace function public.video_retention_sweep()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  a record;
begin
  for a in
    select id, project_id from public.video_assets
     where original_deleted_at is null and retain_until < now()
  loop
    perform public.video_enqueue_job('purge_original', 'purge:' || a.id::text, a.project_id, a.id);
  end loop;

  delete from public.video_jobs
   where status in ('done', 'failed') and updated_at < now() - interval '30 days';
end;
$$;

revoke execute on function public.video_retention_sweep() from public, anon, authenticated;

do $$
begin
  perform cron.schedule('video-dispatch', '* * * * *', 'select public.video_dispatch()');
  perform cron.schedule('video-retention-sweep', '23 4 * * *', 'select public.video_retention_sweep()');
exception when others then
  raise notice 'pg_cron scheduling skipped: %', sqlerrm;
end $$;
