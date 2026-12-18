-- Magic Setup Stage 10: hardening migration.
--
-- * magic_readiness is service-only and reports no customer data.
-- * The foreign-key indexes exist (lookups by connection / approval / step).

\set ON_ERROR_STOP 1
begin;

do $$
declare r jsonb;
begin
  if has_function_privilege('anon', 'public.magic_readiness()', 'execute') then raise exception 'anon can call magic_readiness'; end if;
  if has_function_privilege('authenticated', 'public.magic_readiness()', 'execute') then raise exception 'authenticated can call magic_readiness'; end if;
  if not has_function_privilege('service_role', 'public.magic_readiness()', 'execute') then raise exception 'service_role cannot call magic_readiness'; end if;
  r := public.magic_readiness();
  if (r->>'tables')::int < 30 then raise exception 'magic_readiness table count wrong: %', r; end if;
  if r ?| array['accounts', 'users', 'emails'] then raise exception 'magic_readiness leaks customer data: %', r; end if;
  if jsonb_typeof(r->'cron_jobs') <> 'array' then raise exception 'cron_jobs not an array: %', r; end if;
end $$;

do $$
declare missing text;
begin
  select string_agg(n, ', ') into missing
    from unnest(array[
      'magic_provider_resources_connection_idx', 'magic_workflow_steps_approval_idx', 'magic_jobs_step_idx',
      'magic_approvals_workflow_idx', 'magic_mcp_tokens_client_idx', 'magic_deployments_account_idx'
    ]) n
   where not exists (select 1 from pg_indexes where schemaname = 'public' and indexname = n);
  if missing is not null then raise exception 'missing indexes: %', missing; end if;
end $$;

rollback;
select 'stage10_hardening: ok' as result;
