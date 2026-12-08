-- Reel editor: the `edit` job kind, one instruction at a time per reel,
-- the instruction travels in the payload, and only the service role can queue.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (5, 'Bistro');
insert into public.video_projects (id, client_id, name, status)
values ('88888888-8888-8888-8888-888888888881', 5, 'Edit me', 'ready');
insert into public.video_reels (id, project_id, title, position, status) values
  ('99999999-9999-9999-9999-999999999991', '88888888-8888-8888-8888-888888888881', 'A', 0, 'ready');

select public.video_enqueue_edit('99999999-9999-9999-9999-999999999991', 'Make it faster');
select public.video_enqueue_edit('99999999-9999-9999-9999-999999999991', 'Something else');
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'edit') = 1, 'one edit at a time';
  assert (select payload->>'instruction' from public.video_jobs where kind = 'edit') = 'Make it faster',
    'instruction kept';
  assert (select reel_id from public.video_jobs where kind = 'edit')
    = '99999999-9999-9999-9999-999999999991', 'tied to the reel';
  assert (select project_id from public.video_jobs where kind = 'edit')
    = '88888888-8888-8888-8888-888888888881', 'tied to the project';
end $$;

-- Long instructions are capped.
update public.video_jobs set status = 'done' where kind = 'edit';
select public.video_enqueue_edit('99999999-9999-9999-9999-999999999991', repeat('x', 5000));
do $$ begin
  assert (select length(payload->>'instruction') from public.video_jobs
           where kind = 'edit' and status = 'queued') = 1000, 'capped at 1000';
end $$;

-- A failed edit doesn't touch the reel or the project (only render failures do).
update public.video_jobs set status = 'failed', message = 'nope' where kind = 'edit' and status = 'queued';
do $$ begin
  assert (select status from public.video_reels where id = '99999999-9999-9999-9999-999999999991') = 'ready',
    'reel untouched by a failed edit';
  assert (select status from public.video_projects where id = '88888888-8888-8888-8888-888888888881') = 'ready',
    'project untouched by a failed edit';
end $$;

-- Unknown reel: nothing queued, no error.
select public.video_enqueue_edit('99999999-9999-9999-9999-999999999990', 'x');

-- Grants: service role only.
do $$ begin
  assert not has_function_privilege('anon', 'public.video_enqueue_edit(uuid, text)', 'execute'), 'anon cannot queue';
  assert not has_function_privilege('authenticated', 'public.video_enqueue_edit(uuid, text)', 'execute'),
    'signed-in users cannot queue';
  assert has_function_privilege('service_role', 'public.video_enqueue_edit(uuid, text)', 'execute'), 'service role can';
end $$;
rollback;
