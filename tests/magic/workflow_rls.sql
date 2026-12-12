-- Magic Setup Stage 6 — workflow engine.
--
-- * At most one live setup per website; a partially complete one doesn't block a new one.
-- * At most one queued/running job per workflow (no double-driving).
-- * magic_claim_jobs claims only due jobs, skips rows another worker holds,
--   re-queues stale locks, and can't be called from a browser.
-- * Members read their own workflows/steps, never another account's, never
--   jobs, and can't write any of them.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a6', 'kai@example.test'),
  ('00000000-0000-0000-0000-0000000000b6', 'lee@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000a6', 'Kai Co') as kai_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000b6', 'Lee Co') as lee_acct \gset

insert into public.magic_projects (id, account_id, name, slug) values
  ('00000000-0000-0000-0000-00000000a6f0', :'kai_acct', 'Kai site', 'kai-site'),
  ('00000000-0000-0000-0000-00000000b6f0', :'lee_acct', 'Lee site', 'lee-site');

insert into public.magic_workflows (id, account_id, project_id, status, idempotency_key) values
  ('00000000-0000-0000-0000-00000000a6e1', :'kai_acct', '00000000-0000-0000-0000-00000000a6f0', 'running', 'k1'),
  ('00000000-0000-0000-0000-00000000b6e1', :'lee_acct', '00000000-0000-0000-0000-00000000b6f0', 'queued', 'l1');

insert into public.magic_workflow_steps (id, workflow_id, account_id, step_key, position, status) values
  ('00000000-0000-0000-0000-00000000a6d1', '00000000-0000-0000-0000-00000000a6e1', :'kai_acct', 'collect_requirements', 0, 'queued'),
  ('00000000-0000-0000-0000-00000000b6d1', '00000000-0000-0000-0000-00000000b6e1', :'lee_acct', 'collect_requirements', 0, 'queued');

do $$
begin
  begin
    insert into public.magic_workflows (account_id, project_id, status, idempotency_key)
    values ((select account_id from public.magic_projects where slug = 'kai-site'), '00000000-0000-0000-0000-00000000a6f0', 'queued', 'k2');
    raise exception 'two live setups for one website';
  exception when unique_violation then null;
  end;
end $$;
-- Partially complete (domain/email still to come) frees the slot.
update public.magic_workflows set status = 'partially_complete' where id = '00000000-0000-0000-0000-00000000a6e1';
insert into public.magic_workflows (id, account_id, project_id, status, idempotency_key)
values ('00000000-0000-0000-0000-00000000a6e2', :'kai_acct', '00000000-0000-0000-0000-00000000a6f0', 'queued', 'k2');
delete from public.magic_workflows where id = '00000000-0000-0000-0000-00000000a6e2';
update public.magic_workflows set status = 'running' where id = '00000000-0000-0000-0000-00000000a6e1';

-- Jobs: one live per workflow.
insert into public.magic_jobs (id, account_id, workflow_id, step_id, kind, idempotency_key, run_after) values
  ('00000000-0000-0000-0000-00000000a6b1', :'kai_acct', '00000000-0000-0000-0000-00000000a6e1', '00000000-0000-0000-0000-00000000a6d1', 'workflow_step', 'j-a1', now() - interval '1 second'),
  ('00000000-0000-0000-0000-00000000b6b1', :'lee_acct', '00000000-0000-0000-0000-00000000b6e1', '00000000-0000-0000-0000-00000000b6d1', 'workflow_step', 'j-b1', now() + interval '1 hour');
do $$
begin
  begin
    insert into public.magic_jobs (account_id, workflow_id, kind, idempotency_key)
    values ((select account_id from public.magic_projects where slug = 'kai-site'), '00000000-0000-0000-0000-00000000a6e1', 'workflow_step', 'j-a2');
    raise exception 'two live jobs for one workflow';
  exception when unique_violation then null;
  end;
end $$;

-- Claiming: only due jobs.
do $$
declare n int; got uuid;
begin
  select count(*), max(id::text)::uuid into n, got from public.magic_claim_jobs('w1', 5);
  if n <> 1 or got <> '00000000-0000-0000-0000-00000000a6b1' then raise exception 'claim should take only the due job (got % rows)', n; end if;
  if (select status from public.magic_jobs where id = got) <> 'running' then raise exception 'claimed job not running'; end if;
  if (select attempts from public.magic_jobs where id = got) <> 1 then raise exception 'claim did not count the attempt'; end if;
  if (select locked_by from public.magic_jobs where id = got) <> 'w1' then raise exception 'claim did not record the worker'; end if;
  -- A second worker gets nothing (running, not due).
  select count(*) into n from public.magic_claim_jobs('w2', 5);
  if n <> 0 then raise exception 'a running job was claimed twice'; end if;
  -- A stale lock (crashed worker) is re-queued and claimable again.
  update public.magic_jobs set locked_at = now() - interval '6 minutes' where id = got;
  select count(*) into n from public.magic_claim_jobs('w2', 5);
  if n <> 1 then raise exception 'stale lock not recovered'; end if;
  if (select locked_by from public.magic_jobs where id = got) <> 'w2' then raise exception 'recovered job has wrong worker'; end if;
  -- Scoped to a workflow.
  update public.magic_jobs set status = 'queued', run_after = now() - interval '1 second', locked_at = null where id = got;
  update public.magic_jobs set run_after = now() - interval '1 second' where id = '00000000-0000-0000-0000-00000000b6b1';
  select count(*), max(id::text)::uuid into n, got from public.magic_claim_jobs('w3', 5, '00000000-0000-0000-0000-00000000b6e1');
  if n <> 1 or got <> '00000000-0000-0000-0000-00000000b6b1' then raise exception 'workflow-scoped claim took the wrong job'; end if;
end $$;

-- ── As Kai ─────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a6', true);

do $$
begin
  if (select count(*) from public.magic_workflows) <> 1 then raise exception 'Kai should see exactly 1 workflow'; end if;
  if exists (select 1 from public.magic_workflow_steps where workflow_id = '00000000-0000-0000-0000-00000000b6e1') then
    raise exception 'Kai can see Lee''s steps';
  end if;
  begin
    if exists (select 1 from public.magic_jobs) then raise exception 'authenticated can read jobs'; end if;
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.magic_claim_jobs('browser', 5);
    raise exception 'authenticated could claim jobs';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.magic_workflow_steps set status = 'completed' where id = '00000000-0000-0000-0000-00000000a6d1';
    if exists (select 1 from public.magic_workflow_steps where id = '00000000-0000-0000-0000-00000000a6d1' and status = 'completed') then
      raise exception 'authenticated could complete a step';
    end if;
  exception when insufficient_privilege then null;
  end;
  begin
    update public.magic_workflows set status = 'completed' where id = '00000000-0000-0000-0000-00000000a6e1';
    if exists (select 1 from public.magic_workflows where id = '00000000-0000-0000-0000-00000000a6e1' and status = 'completed') then
      raise exception 'authenticated could complete a workflow';
    end if;
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.magic_workflows (account_id, project_id, idempotency_key)
    values ((select account_id from public.magic_projects where slug = 'kai-site'), '00000000-0000-0000-0000-00000000a6f0', 'sneaky');
    raise exception 'authenticated could create a workflow';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
end $$;

reset role;
select 'workflow_rls: ok' as result;
