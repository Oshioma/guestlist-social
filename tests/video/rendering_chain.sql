-- Rendering chain: plan → auto render (no approval), settle → ready + export,
-- failures, versions, and the hardening grants.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (4, 'Cafe');
insert into public.video_projects (id, client_id, name, status, approve_plan_first)
values ('66666666-6666-6666-6666-666666666661', 4, 'Auto', 'plan_ready', false),
       ('66666666-6666-6666-6666-666666666662', 4, 'Approve', 'plan_ready', true);
insert into public.video_reels (id, project_id, title, position) values
  ('77777777-7777-7777-7777-777777777771', '66666666-6666-6666-6666-666666666661', 'A', 0),
  ('77777777-7777-7777-7777-777777777772', '66666666-6666-6666-6666-666666666661', 'B', 1),
  ('77777777-7777-7777-7777-777777777773', '66666666-6666-6666-6666-666666666662', 'C', 0);

-- Plan done, no approval step → every reel queued, project generating.
insert into public.video_jobs (kind, dedupe_key, project_id) values
  ('plan', 'plan:auto', '66666666-6666-6666-6666-666666666661'),
  ('plan', 'plan:appr', '66666666-6666-6666-6666-666666666662');
update public.video_jobs set status = 'done' where kind = 'plan';
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'render'
           and project_id = '66666666-6666-6666-6666-666666666661') = 2, 'auto project renders queued';
  assert (select count(*) from public.video_jobs where kind = 'render'
           and project_id = '66666666-6666-6666-6666-666666666662') = 0, 'approval project waits';
  assert (select status from public.video_projects where id = '66666666-6666-6666-6666-666666666661') = 'generating';
  assert (select bool_and(status = 'queued') from public.video_reels
           where project_id = '66666666-6666-6666-6666-666666666661'), 'reels queued';
  assert (select payload->>'version' from public.video_jobs where kind = 'render' limit 1) = '1', 'version in payload';
end $$;

-- Reel A made, B fails permanently → project ready (1 failed) + export queued.
update public.video_reels set status = 'ready' where id = '77777777-7777-7777-7777-777777777771';
update public.video_jobs set status = 'done' where reel_id = '77777777-7777-7777-7777-777777777771';
do $$ begin
  assert (select status from public.video_projects where id = '66666666-6666-6666-6666-666666666661') = 'generating',
    'still waiting for B';
  assert (select count(*) from public.video_jobs where kind = 'export') = 0, 'no export yet';
end $$;
update public.video_jobs set status = 'failed', message = 'Footage missing'
 where reel_id = '77777777-7777-7777-7777-777777777772';
do $$ begin
  assert (select status from public.video_reels where id = '77777777-7777-7777-7777-777777777772') = 'failed';
  assert (select error from public.video_reels where id = '77777777-7777-7777-7777-777777777772') = 'Footage missing';
  assert (select status from public.video_projects where id = '66666666-6666-6666-6666-666666666661') = 'ready';
  assert (select status_message from public.video_projects where id = '66666666-6666-6666-6666-666666666661')
    = '1 reel ready · 1 couldn''t be made', 'message';
  assert (select count(*) from public.video_jobs where kind = 'export') = 1, 'export queued';
end $$;

-- Re-render with a new version: not deduped against the old one.
update public.video_reels set version = 2, status = 'planned' where id = '77777777-7777-7777-7777-777777777772';
select public.video_enqueue_project_renders('66666666-6666-6666-6666-666666666661');
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'render' and status = 'queued'
           and dedupe_key like '%:2') = 1, 'version 2 queued';
  assert (select status from public.video_reels where id = '77777777-7777-7777-7777-777777777771') = 'ready',
    'made reel untouched';
end $$;

-- A stale (version 1) failure doesn't mark the version-2 reel failed.
insert into public.video_jobs (kind, dedupe_key, project_id, reel_id, payload, status)
values ('render', 'render:stale', '66666666-6666-6666-6666-666666666661',
        '77777777-7777-7777-7777-777777777772', '{"version": 1}', 'running');
update public.video_jobs set status = 'failed' where dedupe_key = 'render:stale';
do $$ begin
  assert (select status from public.video_reels where id = '77777777-7777-7777-7777-777777777772') = 'queued',
    'stale failure ignored';
end $$;

-- Hardening: trigger functions not callable over the API; triggers still fire.
do $$ begin
  assert not has_function_privilege('anon', 'public.video_jobs_chain()', 'execute'), 'anon revoked';
  assert not has_function_privilege('authenticated', 'public.video_jobs_chain_render()', 'execute'), 'auth revoked';
  assert not has_function_privilege('authenticated', 'public.video_enqueue_render(uuid)', 'execute');
  assert has_function_privilege('service_role', 'public.video_enqueue_project_renders(uuid)', 'execute');
end $$;
rollback;
\echo 'video rendering chain tests: all passed'
