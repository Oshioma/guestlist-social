-- Magic Setup Stage 8a — health checks.
--
-- * Health rows are grouped by run_id with a bounded area/summary.
-- * Members read their own account's health checks, never another account's,
--   and can't write them.
-- * The project health summary (health_status / health_checked_at) only
--   changes through the service role: a customer's own project update keeps it.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a9', 'ana@example.test'),
  ('00000000-0000-0000-0000-0000000000b9', 'bo@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000a9', 'Ana Co') as ana_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000b9', 'Bo Co') as bo_acct \gset

insert into public.magic_projects (id, account_id, name, slug, status) values
  ('00000000-0000-0000-0000-00000000a9f0', :'ana_acct', 'Ana site', 'ana-site', 'active'),
  ('00000000-0000-0000-0000-00000000b9f0', :'bo_acct', 'Bo site', 'bo-site', 'active');

insert into public.magic_health_checks (account_id, project_id, run_id, area, check_key, status, summary, details) values
  (:'ana_acct', '00000000-0000-0000-0000-00000000a9f0', '11111111-1111-1111-1111-111111111111', 'website', 'website', 'ok', 'Up', '{"title":"Live website"}'),
  (:'ana_acct', '00000000-0000-0000-0000-00000000a9f0', '11111111-1111-1111-1111-111111111111', 'database', 'database', 'fail', 'Paused', '{"title":"Database","repairs":["restore_database"]}'),
  (:'bo_acct', '00000000-0000-0000-0000-00000000b9f0', '22222222-2222-2222-2222-222222222222', 'website', 'website', 'ok', 'Up', '{}');

-- Service role (postgres here) sets the summary.
update public.magic_projects set health_status = 'fail', health_checked_at = now() where slug = 'ana-site';

do $$
begin
  begin
    insert into public.magic_health_checks (account_id, project_id, area, check_key, status, summary)
    values ((select account_id from public.magic_projects where slug = 'ana-site'), '00000000-0000-0000-0000-00000000a9f0', 'weather', 'x', 'ok', 'x');
    raise exception 'unknown area accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.magic_health_checks (account_id, project_id, area, check_key, status, summary)
    values ((select account_id from public.magic_projects where slug = 'ana-site'), '00000000-0000-0000-0000-00000000a9f0', 'website', 'x', 'ok', repeat('x', 1001));
    raise exception 'oversized summary accepted';
  exception when check_violation then null;
  end;
  begin
    update public.magic_projects set health_status = 'great' where slug = 'ana-site';
    raise exception 'unknown health status accepted';
  exception when check_violation then null;
  end;
  if (select health_status from public.magic_projects where slug = 'ana-site') <> 'fail' then raise exception 'service role should set health_status'; end if;
end $$;

-- ── As Ana ─────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a9', true);

do $$
begin
  if (select count(*) from public.magic_health_checks) <> 2 then raise exception 'Ana should see exactly her two health rows'; end if;
  if exists (select 1 from public.magic_health_checks where project_id = '00000000-0000-0000-0000-00000000b9f0') then raise exception 'Ana can see Bo''s health checks'; end if;
  begin
    insert into public.magic_health_checks (account_id, project_id, area, check_key, status, summary)
    values ((select account_id from public.magic_projects where slug = 'ana-site'), '00000000-0000-0000-0000-00000000a9f0', 'website', 'fake', 'ok', 'all good');
    raise exception 'authenticated could write a health check';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
  -- A customer's own project update can't change the health summary.
  update public.magic_projects set name = 'Ana site 2', health_status = 'ok', health_checked_at = now() - interval '9 days' where slug = 'ana-site';
end $$;

reset role;

do $$
begin
  if (select name from public.magic_projects where slug = 'ana-site') <> 'Ana site 2' then raise exception 'the customer''s rename should still apply'; end if;
  if (select health_status from public.magic_projects where slug = 'ana-site') <> 'fail' then raise exception 'a customer changed health_status'; end if;
  if (select health_checked_at from public.magic_projects where slug = 'ana-site') < now() - interval '1 day' then raise exception 'a customer changed health_checked_at'; end if;
end $$;

select 'maintenance_rls: ok' as result;
