-- Job chaining: ingest → analyse → match, failure handling, brief versions.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (2, 'Bar');
insert into public.video_projects (id, client_id, name)
values ('33333333-3333-3333-3333-333333333333', 2, 'Dec');
insert into public.video_assets (id, client_id, project_id, storage_path, original_filename, size_bytes) values
  ('44444444-4444-4444-4444-444444444441', 2, '33333333-3333-3333-3333-333333333333', '2/p/1.mp4', '1.mp4', 1),
  ('44444444-4444-4444-4444-444444444442', 2, '33333333-3333-3333-3333-333333333333', '2/p/2.mp4', '2.mp4', 1);

-- Ingest done for file 1 → analyse queued, project analysing.
update public.video_jobs set status = 'done'
 where dedupe_key = 'ingest:44444444-4444-4444-4444-444444444441';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'analyse') = 1, 'analyse queued after ingest';
  assert (select status from public.video_projects where id = '33333333-3333-3333-3333-333333333333') = 'analysing',
    'project analysing';
end $$;

-- Analyse 1 done while file 2 still ingesting → no match yet.
update public.video_assets set analysed_at = now() where id = '44444444-4444-4444-4444-444444444441';
update public.video_jobs set status = 'done'
 where dedupe_key = 'analyse:44444444-4444-4444-4444-444444444441';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'match') = 0, 'no match while files pending';
end $$;

-- File 2 fails ingest permanently → match runs for what we have.
update public.video_jobs set status = 'failed'
 where dedupe_key = 'ingest:44444444-4444-4444-4444-444444444442';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'match') = 1, 'match queued after last pending fails';
  assert (select dedupe_key from public.video_jobs where kind = 'match') =
    'match:33333333-3333-3333-3333-333333333333:1', 'dedupe per brief version';
end $$;

-- Same version again → deduped; new brief version → a second match.
select public.video_enqueue_match('33333333-3333-3333-3333-333333333333');
do $$ begin assert (select count(*) from public.video_jobs where kind = 'match') = 1, 'deduped'; end $$;
update public.video_jobs set status = 'running' where kind = 'match';
update public.video_projects set brief_version = 2 where id = '33333333-3333-3333-3333-333333333333';
select public.video_enqueue_match('33333333-3333-3333-3333-333333333333');
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'match') = 2, 'new version queues again';
end $$;

-- New status value accepted.
update public.video_projects set status = 'analysed' where id = '33333333-3333-3333-3333-333333333333';
rollback;
\echo 'video analysis chain tests: all passed'
