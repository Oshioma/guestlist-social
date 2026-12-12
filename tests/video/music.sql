-- Music: a new track queues a `music` job, a retry queues another, tracks
-- and the project's music choice are validated, and deleting a track clears
-- the project's choice.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (6, 'Bar');
insert into public.video_music_tracks (id, client_id, title, rights_note, storage_path)
values ('aaaaaaaa-0000-0000-0000-000000000001', null, 'House beat', 'Epidemic Sound', 'house/1.mp3');

do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'music') = 1, 'music job queued';
  assert (select payload->>'track_id' from public.video_jobs where kind = 'music')
    = 'aaaaaaaa-0000-0000-0000-000000000001';
end $$;

-- Failed → retry (status back to uploaded) queues again.
update public.video_jobs set status = 'failed' where kind = 'music';
update public.video_music_tracks set status = 'failed' where id = 'aaaaaaaa-0000-0000-0000-000000000001';
update public.video_music_tracks set status = 'uploaded' where id = 'aaaaaaaa-0000-0000-0000-000000000001';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'music' and status = 'queued') = 1, 'retry queued';
end $$;
-- Becoming ready doesn't queue anything.
update public.video_music_tracks set status = 'ready' where id = 'aaaaaaaa-0000-0000-0000-000000000001';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'music') = 2, 'no job on ready';
end $$;

-- A licence note is required.
do $$ begin
  begin
    insert into public.video_music_tracks (title, rights_note, storage_path) values ('x', '', 'house/2.mp3');
    raise exception 'empty licence accepted';
  exception when check_violation then null;
  end;
end $$;

-- Project choice, volume limits, and delete → set null.
insert into public.video_projects (id, client_id, name, music_track_id)
values ('bbbbbbbb-0000-0000-0000-000000000001', 6, 'With music', 'aaaaaaaa-0000-0000-0000-000000000001');
do $$ begin
  assert (select beat_sync from public.video_projects where id = 'bbbbbbbb-0000-0000-0000-000000000001');
  begin
    update public.video_projects set music_volume = 5 where id = 'bbbbbbbb-0000-0000-0000-000000000001';
    raise exception 'loud volume accepted';
  exception when check_violation then null;
  end;
end $$;
delete from public.video_music_tracks where id = 'aaaaaaaa-0000-0000-0000-000000000001';
do $$ begin
  assert (select music_track_id from public.video_projects where id = 'bbbbbbbb-0000-0000-0000-000000000001') is null,
    'deleted track cleared from the project';
end $$;

-- Grants / RLS.
do $$ begin
  assert not has_function_privilege('authenticated', 'public.video_music_enqueue()', 'execute');
  assert (select relrowsecurity from pg_class where oid = 'public.video_music_tracks'::regclass), 'RLS on';
end $$;
rollback;
