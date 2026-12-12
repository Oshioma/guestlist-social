-- Magic Setup Stage 5 — Supabase databases and approvals.
--
-- * At most one live Supabase database per website (race guard).
-- * At most one pending "create database" request per website; migrations
--   can queue.
-- * Members read only their own account's approvals and can never write
--   them (approving is a server action that checks the role).
-- * Database passwords in magic_credentials are invisible to browsers.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a5', 'ivy@example.test'),
  ('00000000-0000-0000-0000-0000000000b5', 'jon@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000a5', 'Ivy Co') as ivy_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000b5', 'Jon Co') as jon_acct \gset

insert into public.magic_projects (id, account_id, name, slug) values
  ('00000000-0000-0000-0000-00000000a5f0', :'ivy_acct', 'Ivy site', 'ivy-site'),
  ('00000000-0000-0000-0000-00000000b5f0', :'jon_acct', 'Jon site', 'jon-site');

-- Two workspaces may each hold their own grant to the same Supabase organization.
insert into public.magic_provider_connections (id, account_id, provider, status, external_account_id, external_account_name) values
  ('00000000-0000-0000-0000-00000000a5c0', :'ivy_acct', 'supabase', 'connected', 'shared-org', 'Shared'),
  ('00000000-0000-0000-0000-00000000b5c0', :'jon_acct', 'supabase', 'connected', 'shared-org', 'Shared');

insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status)
values (:'ivy_acct', '00000000-0000-0000-0000-00000000a5f0', '00000000-0000-0000-0000-00000000a5c0', 'supabase', 'supabase_project', 'pending:ivy-site', 'ivy-site', 'creating');

do $$
begin
  begin
    insert into public.magic_provider_resources (account_id, project_id, provider, resource_type, external_id, status)
    values ((select account_id from public.magic_projects where slug = 'ivy-site'), '00000000-0000-0000-0000-00000000a5f0', 'supabase', 'supabase_project', 'abcdefghijklmnopqrst', 'active');
    raise exception 'two live databases for one website';
  exception when unique_violation then null;
  end;
end $$;
-- A detached database doesn't block a new one.
update public.magic_provider_resources set status = 'detached' where external_id = 'pending:ivy-site';
insert into public.magic_provider_resources (account_id, project_id, provider, resource_type, external_id, status, lease_until)
values (:'ivy_acct', '00000000-0000-0000-0000-00000000a5f0', 'supabase', 'supabase_project', 'abcdefghijklmnopqrst', 'active', now());

-- Approvals.
insert into public.magic_approvals (id, account_id, project_id, action, risk, summary, plan) values
  ('00000000-0000-0000-0000-00000000a5a1', :'ivy_acct', '00000000-0000-0000-0000-00000000a5f0', 'supabase.create_database', 'medium', 'Create db', '{"fingerprint":"x"}'),
  ('00000000-0000-0000-0000-00000000a5a2', :'ivy_acct', '00000000-0000-0000-0000-00000000a5f0', 'supabase.apply_migration', 'medium', 'Change 1', '{}'),
  ('00000000-0000-0000-0000-00000000a5a3', :'ivy_acct', '00000000-0000-0000-0000-00000000a5f0', 'supabase.apply_migration', 'high', 'Change 2', '{}'),
  ('00000000-0000-0000-0000-00000000b5a1', :'jon_acct', '00000000-0000-0000-0000-00000000b5f0', 'supabase.create_database', 'medium', 'Jon db', '{}');
do $$
begin
  begin
    insert into public.magic_approvals (account_id, project_id, action, summary)
    values ((select account_id from public.magic_projects where slug = 'ivy-site'), '00000000-0000-0000-0000-00000000a5f0', 'supabase.create_database', 'Again');
    raise exception 'two pending create-database requests for one website';
  exception when unique_violation then null;
  end;
  begin
    update public.magic_approvals set error = repeat('x', 1001) where id = '00000000-0000-0000-0000-00000000a5a2';
    raise exception 'oversized approval error accepted';
  exception when check_violation then null;
  end;
end $$;
-- Once consumed, a new create request may be made.
update public.magic_approvals set status = 'consumed', executed_at = now(), result = '{"ref":"abcdefghijklmnopqrst"}' where id = '00000000-0000-0000-0000-00000000a5a1';
insert into public.magic_approvals (account_id, project_id, action, summary)
values (:'ivy_acct', '00000000-0000-0000-0000-00000000a5f0', 'supabase.create_database', 'Again');

insert into public.magic_credentials (account_id, connection_id, project_id, kind, ciphertext, iv, auth_tag)
values (:'ivy_acct', '00000000-0000-0000-0000-00000000a5c0', '00000000-0000-0000-0000-00000000a5f0', 'db_password', 'c', 'i', 't');

-- ── As Ivy ─────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a5', true);

do $$
begin
  if (select count(*) from public.magic_approvals) <> 4 then
    raise exception 'Ivy should see her 4 approvals, saw %', (select count(*) from public.magic_approvals);
  end if;
  if exists (select 1 from public.magic_approvals where summary = 'Jon db') then raise exception 'Ivy can see Jon''s approval'; end if;
  if exists (select 1 from public.magic_provider_connections where account_id <> (select account_id from public.magic_projects where slug = 'ivy-site')) then
    raise exception 'Ivy can see another account''s connection';
  end if;
  if exists (select 1 from public.magic_provider_resources where project_id = '00000000-0000-0000-0000-00000000b5f0') then
    raise exception 'Ivy can see Jon''s resources';
  end if;
  -- Approving from the browser must be impossible.
  begin
    update public.magic_approvals set status = 'consumed' where id = '00000000-0000-0000-0000-00000000a5a2';
    if exists (select 1 from public.magic_approvals where id = '00000000-0000-0000-0000-00000000a5a2' and status = 'consumed') then
      raise exception 'authenticated could approve directly';
    end if;
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.magic_approvals (account_id, project_id, action, summary)
    values ((select account_id from public.magic_projects where slug = 'ivy-site'), '00000000-0000-0000-0000-00000000a5f0', 'supabase.apply_migration', 'sneaky');
    raise exception 'authenticated could create an approval';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
  -- Credentials (database passwords) are never visible.
  begin
    if exists (select 1 from public.magic_credentials) then raise exception 'authenticated can read credentials'; end if;
  exception when insufficient_privilege then null;
  end;
end $$;

reset role;
select 'supabase_db_rls: ok' as result;
