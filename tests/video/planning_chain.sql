-- Planning chain: first match → plan; re-match with a plan → no re-plan;
-- plan failure → project back to analysed with a reason.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (3, 'Deli');
insert into public.video_projects (id, client_id, name, status)
values ('55555555-5555-5555-5555-555555555555', 3, 'Jan', 'analysed');

insert into public.video_jobs (kind, dedupe_key, project_id)
values ('match', 'match:5555:1', '55555555-5555-5555-5555-555555555555');
update public.video_jobs set status = 'done' where dedupe_key = 'match:5555:1';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'plan') = 1, 'plan queued after first match';
end $$;

-- Plan fails permanently → project back to analysed, with the reason.
update public.video_projects set status = 'planning' where id = '55555555-5555-5555-5555-555555555555';
update public.video_jobs set status = 'failed', error = 'AI declined' where kind = 'plan';
do $$ begin
  assert (select status from public.video_projects where id = '55555555-5555-5555-5555-555555555555') = 'analysed',
    'back to analysed';
  assert (select status_message from public.video_projects where id = '55555555-5555-5555-5555-555555555555')
    like 'Couldn''t plan the reels: AI declined%', 'reason shown';
end $$;

-- Once reels exist, a re-match (brief edit) leaves the plan alone.
insert into public.video_reels (project_id, title) values ('55555555-5555-5555-5555-555555555555', 'Food');
insert into public.video_jobs (kind, dedupe_key, project_id)
values ('match', 'match:5555:2', '55555555-5555-5555-5555-555555555555');
update public.video_jobs set status = 'done' where dedupe_key = 'match:5555:2';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'plan') = 1, 'no auto re-plan over an existing plan';
end $$;

-- Explicit re-plan with an instruction is queued, and deduped while active.
select public.video_enqueue_plan('55555555-5555-5555-5555-555555555555', '{"instruction": "faster"}');
select public.video_enqueue_plan('55555555-5555-5555-5555-555555555555', '{"instruction": "slower"}');
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'plan' and status = 'queued') = 1, 'deduped';
  assert (select payload->>'instruction' from public.video_jobs where kind = 'plan' and status = 'queued') = 'faster',
    'payload kept';
end $$;
rollback;
\echo 'video planning chain tests: all passed'
