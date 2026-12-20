-- Stuck jobs: a running job whose lock is 3+ minutes old is queued again by
-- the cron (or failed once out of tries); fresh ones are left alone.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (41, 'Stuck');
insert into public.video_projects (id, client_id, name, status)
values ('cdcdcdcd-0000-0000-0000-000000000001', 41, 'Stuck', 'ready');
insert into public.video_jobs (id, kind, dedupe_key, project_id, status, attempts, max_attempts, locked_at, locked_by) values
  ('cdcdcdcd-0000-0000-0000-0000000000a1', 'render', 'stuck:a', 'cdcdcdcd-0000-0000-0000-000000000001', 'running', 1, 3, now() - interval '4 minutes', 'w1'),
  ('cdcdcdcd-0000-0000-0000-0000000000a2', 'render', 'stuck:b', 'cdcdcdcd-0000-0000-0000-000000000001', 'running', 1, 3, now() - interval '30 seconds', 'w2'),
  ('cdcdcdcd-0000-0000-0000-0000000000a3', 'render', 'stuck:c', 'cdcdcdcd-0000-0000-0000-000000000001', 'running', 3, 3, now() - interval '10 minutes', 'w3');

select public.video_dispatch();
do $$ begin
  assert (select status from public.video_jobs where id = 'cdcdcdcd-0000-0000-0000-0000000000a1') = 'queued',
    'stale job queued again';
  assert (select locked_by from public.video_jobs where id = 'cdcdcdcd-0000-0000-0000-0000000000a1') is null,
    'lock released';
  assert (select status from public.video_jobs where id = 'cdcdcdcd-0000-0000-0000-0000000000a2') = 'running',
    'a job with a fresh heartbeat is left alone';
  assert (select status from public.video_jobs where id = 'cdcdcdcd-0000-0000-0000-0000000000a3') = 'failed',
    'out of tries: failed, not looping';
end $$;

-- The worker's claim also recovers stale jobs and picks the requeued one up.
update public.video_jobs set locked_at = now() - interval '5 minutes' where id = 'cdcdcdcd-0000-0000-0000-0000000000a2';
do $$
declare n int;
begin
  select count(*) into n from public.video_claim_jobs('w9', array['render'], 5);
  assert n = 2, 'both recovered jobs claimed';
  assert (select count(*) from public.video_jobs where locked_by = 'w9' and status = 'running') = 2, 'claimed by the new worker';
end $$;

set local role authenticated;
do $$ begin
  begin
    perform public.video_requeue_stale_jobs(3);
    assert false, 'signed-in users could requeue jobs';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
rollback;
