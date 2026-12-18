-- Magic Setup Stage 10 (hardening): indexes for foreign keys that are looked
-- up by value (disconnect, approval → step, job → step, token → client) or
-- cascaded on delete (account / connection removal). Additive and idempotent:
-- no data changes, no policy changes. The Magic tables are small, so plain
-- CREATE INDEX (not CONCURRENTLY, which can't run inside a migration) only
-- holds its lock for a moment.

create index if not exists magic_provider_resources_connection_idx on public.magic_provider_resources (connection_id);
create index if not exists magic_provider_resources_account_idx    on public.magic_provider_resources (account_id);
create index if not exists magic_deployments_connection_idx        on public.magic_deployments (connection_id) where connection_id is not null;
create index if not exists magic_deployments_account_idx           on public.magic_deployments (account_id);
create index if not exists magic_domains_account_idx               on public.magic_domains (account_id);
create index if not exists magic_domains_connection_idx            on public.magic_domains (connection_id) where connection_id is not null;
create index if not exists magic_credentials_account_idx           on public.magic_credentials (account_id);
create index if not exists magic_credentials_project_idx           on public.magic_credentials (project_id) where project_id is not null;
create index if not exists magic_workflow_steps_account_idx        on public.magic_workflow_steps (account_id);
create index if not exists magic_workflow_steps_approval_idx       on public.magic_workflow_steps (approval_id) where approval_id is not null;
create index if not exists magic_jobs_account_idx                  on public.magic_jobs (account_id);
create index if not exists magic_jobs_step_idx                     on public.magic_jobs (step_id) where step_id is not null;
create index if not exists magic_approvals_workflow_idx            on public.magic_approvals (workflow_id) where workflow_id is not null;
create index if not exists magic_environment_variables_account_idx on public.magic_environment_variables (account_id);
create index if not exists magic_security_findings_account_idx     on public.magic_security_findings (account_id);
create index if not exists magic_project_context_account_idx       on public.magic_project_context (account_id);
create index if not exists magic_email_configurations_connection_idx on public.magic_email_configurations (connection_id) where connection_id is not null;
create index if not exists magic_notifications_user_idx            on public.magic_notifications (user_id) where user_id is not null;
create index if not exists magic_usage_events_project_idx          on public.magic_usage_events (project_id) where project_id is not null;
create index if not exists magic_webhook_events_account_idx        on public.magic_webhook_events (account_id) where account_id is not null;
create index if not exists magic_oauth_states_account_idx          on public.magic_oauth_states (account_id);
create index if not exists magic_oauth_states_user_idx             on public.magic_oauth_states (user_id);
create index if not exists magic_mcp_grants_account_idx            on public.magic_mcp_grants (account_id);
create index if not exists magic_mcp_auth_codes_client_idx         on public.magic_mcp_auth_codes (client_id);
create index if not exists magic_mcp_auth_codes_grant_idx          on public.magic_mcp_auth_codes (grant_id) where grant_id is not null;
create index if not exists magic_mcp_tokens_client_idx             on public.magic_mcp_tokens (client_id);
create index if not exists magic_provider_installations_connection_idx on public.magic_provider_installations (connection_id) where connection_id is not null;
create index if not exists magic_domain_orders_connection_idx      on public.magic_domain_orders (connection_id) where connection_id is not null;

-- Launch readiness for /magic/admin: which Magic cron jobs exist (names,
-- schedule, active), whether pg_cron and call_app_cron are present, and how
-- many magic_* tables there are. No customer data. Service role only.
create or replace function public.magic_readiness()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  has_cron boolean;
  jobs jsonb := '[]'::jsonb;
begin
  select exists (select 1 from pg_extension where extname = 'pg_cron') into has_cron;
  if has_cron then
    execute $q$
      select coalesce(jsonb_agg(jsonb_build_object('name', jobname, 'schedule', schedule, 'active', active) order by jobname), '[]'::jsonb)
        from cron.job where jobname like 'magic-%'
    $q$ into jobs;
  end if;
  return jsonb_build_object(
    'pg_cron', has_cron,
    'call_app_cron', exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'call_app_cron'),
    'cron_jobs', jobs,
    'tables', (select count(*) from information_schema.tables where table_schema = 'public' and table_name like 'magic\_%')
  );
end;
$$;
revoke all on function public.magic_readiness() from public, anon, authenticated;
grant execute on function public.magic_readiness() to service_role;
