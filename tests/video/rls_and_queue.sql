-- Assertions for the video editor migration: staff-only RLS, job dedupe,
-- atomic claiming, stale reclaim, dispatch and retention.
\set ON_ERROR_STOP 1
begin;
insert into auth.users (id) values
  ('00000000-0000-0000-0000-00000000000a'), ('00000000-0000-0000-0000-00000000000b');
insert into public.user_roles values ('00000000-0000-0000-0000-00000000000a', 'admin');
insert into public.clients (id, name) values (1, 'Cafe');

-- Service role (postgres here) creates a project + asset → ingest job queued.
insert into public.video_projects (id, client_id, name) values ('11111111-1111-1111-1111-111111111111', 1, 'Nov');
insert into public.video_assets (id, client_id, project_id, storage_path, original_filename, size_bytes)
values ('22222222-2222-2222-2222-222222222222', 1, '11111111-1111-1111-1111-111111111111', '1/p/a.mp4', 'a.mp4', 10);
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'ingest') = 1, 'ingest job enqueued';
end $$;

-- Duplicate enqueue is ignored while active.
select public.video_enqueue_job('ingest', 'ingest:22222222-2222-2222-2222-222222222222');
do $$ begin
  assert (select count(*) from public.video_jobs) = 1, 'dedupe holds';
end $$;

-- Staff sees it; non-staff sees nothing and cannot insert.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000a';
do $$ begin
  assert (select count(*) from public.video_projects) = 1, 'staff sees project';
  assert (select count(*) from public.video_jobs) = 1, 'staff reads jobs';
end $$;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000b';
do $$ begin
  assert (select count(*) from public.video_projects) = 0, 'non-staff sees nothing';
  assert (select count(*) from public.video_assets) = 0, 'non-staff sees no assets';
  assert (select count(*) from public.video_jobs) = 0, 'non-staff sees no jobs';
end $$;
do $$ begin
  begin
    insert into public.video_projects (client_id, name) values (1, 'x');
    raise exception 'non-staff insert should fail';
  exception when insufficient_privilege then null;
  end;
end $$;
-- Even staff can't write jobs directly.
set local request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000a';
do $$ begin
  begin
    insert into public.video_jobs (kind) values ('ingest');
    raise exception 'staff job insert should fail';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- Dispatch is a no-op until configured, then posts.
select public.video_dispatch();
do $$ begin assert (select count(*) from net.calls) = 0, 'unconfigured dispatch is silent'; end $$;
update public.cron_runtime_config set value = 'https://worker.test/dispatch' where key = 'video_worker_url';
update public.cron_runtime_config set value = 's3cret' where key = 'video_worker_secret';
select public.video_dispatch();
do $$ begin assert (select count(*) from net.calls) = 1, 'configured dispatch posts'; end $$;

-- Claim: exactly one worker gets the job.
do $$ declare n int; begin
  select count(*) into n from public.video_claim_jobs('w1', array['ingest'], 5);
  assert n = 1, 'w1 claims one';
  select count(*) into n from public.video_claim_jobs('w2', array['ingest'], 5);
  assert n = 0, 'w2 claims none';
end $$;

-- Stale running job is reclaimed.
update public.video_jobs set locked_at = now() - interval '2 hours';
do $$ declare n int; begin
  select count(*) into n from public.video_claim_jobs('w3', array['ingest'], 5);
  assert n = 1, 'stale job reclaimed';
  assert (select attempts from public.video_jobs limit 1) = 2, 'attempt counted';
end $$;

-- Retention: an expired original gets a purge job.
update public.video_assets set retain_until = now() - interval '1 day';
select public.video_retention_sweep();
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'purge_original') = 1, 'purge queued';
end $$;
rollback;
\echo 'video tests: all passed'
