-- Captions: analysis finishing for a file with sound queues one `transcribe`
-- job; silent or already-transcribed files don't; style is checked.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (8, 'Deli');
insert into public.video_projects (id, client_id, name)
values ('cccccccc-0000-0000-0000-000000000001', 8, 'Talky');
insert into public.video_assets (id, client_id, project_id, storage_path, original_filename, size_bytes, has_audio)
values ('dddddddd-0000-0000-0000-000000000001', 8, 'cccccccc-0000-0000-0000-000000000001', '8/c/1.mp4', 'a.mp4', 100, true),
       ('dddddddd-0000-0000-0000-000000000002', 8, 'cccccccc-0000-0000-0000-000000000001', '8/c/2.mp4', 'b.mp4', 100, false);

insert into public.video_jobs (kind, dedupe_key, project_id, asset_id) values
  ('analyse', 'an:1', 'cccccccc-0000-0000-0000-000000000001', 'dddddddd-0000-0000-0000-000000000001'),
  ('analyse', 'an:2', 'cccccccc-0000-0000-0000-000000000001', 'dddddddd-0000-0000-0000-000000000002');
update public.video_jobs set status = 'done' where kind = 'analyse';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'transcribe') = 1, 'only the file with sound';
  assert (select asset_id from public.video_jobs where kind = 'transcribe') = 'dddddddd-0000-0000-0000-000000000001';
end $$;

-- Already transcribed → a re-analysis doesn't transcribe again.
update public.video_jobs set status = 'done' where kind = 'transcribe';
update public.video_assets set transcribed_at = now(), transcript = '{"words": []}'
 where id = 'dddddddd-0000-0000-0000-000000000001';
insert into public.video_jobs (kind, dedupe_key, project_id, asset_id)
values ('analyse', 'an:1b', 'cccccccc-0000-0000-0000-000000000001', 'dddddddd-0000-0000-0000-000000000001');
update public.video_jobs set status = 'done' where dedupe_key = 'an:1b';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'transcribe') = 1, 'no second transcribe';
end $$;

do $$ begin
  assert not (select captions from public.video_projects where id = 'cccccccc-0000-0000-0000-000000000001'),
    'captions off by default';
  begin
    update public.video_projects set caption_style = 'comic' where id = 'cccccccc-0000-0000-0000-000000000001';
    raise exception 'bad style accepted';
  exception when check_violation then null;
  end;
  assert not has_function_privilege('authenticated', 'public.video_jobs_chain_transcribe()', 'execute');
end $$;
rollback;
