-- Magic Setup Stage 7b — email configurations (Resend).
--
-- * One email setup per website; records/steps keep their JSON shape; region,
--   from_name and last_error are bounded.
-- * Members read their own email setups, never another account's, can't write
--   them, and can never read the encrypted sending key.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a8', 'ola@example.test'),
  ('00000000-0000-0000-0000-0000000000b8', 'pip@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000a8', 'Ola Co') as ola_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000b8', 'Pip Co') as pip_acct \gset

insert into public.magic_projects (id, account_id, name, slug) values
  ('00000000-0000-0000-0000-00000000a8f0', :'ola_acct', 'Ola site', 'ola-site'),
  ('00000000-0000-0000-0000-00000000b8f0', :'pip_acct', 'Pip site', 'pip-site');

insert into public.magic_provider_connections (id, account_id, provider, status) values
  ('00000000-0000-0000-0000-00000000a8c0', :'ola_acct', 'resend', 'connected');

insert into public.magic_email_configurations (account_id, project_id, connection_id, sending_domain, from_address, from_name, external_domain_id, region, records, steps, status) values
  (:'ola_acct', '00000000-0000-0000-0000-00000000a8f0', '00000000-0000-0000-0000-00000000a8c0', 'ola.example', 'hello@ola.example', 'Ola', 'd91cd9bd-1176-453e-8fc1-35364d380206', 'eu-west-1',
   '[{"type":"TXT","host":"resend._domainkey","value":"p=x","state":"pending","required":true}]', '{"dns":{"status":"done","at":"2026-12-12T00:00:00Z"}}', 'verifying'),
  (:'pip_acct', '00000000-0000-0000-0000-00000000b8f0', null, 'pip.example', 'hello@pip.example', null, null, null, '[]', '{}', 'pending');

-- The sending key lives encrypted in magic_credentials (service role only).
insert into public.magic_credentials (account_id, connection_id, project_id, kind, ciphertext, iv, auth_tag) values
  (:'ola_acct', '00000000-0000-0000-0000-00000000a8c0', '00000000-0000-0000-0000-00000000a8f0', 'api_key', 'c', 'i', 't');

do $$
begin
  begin
    insert into public.magic_email_configurations (account_id, project_id, sending_domain)
    values ((select account_id from public.magic_projects where slug = 'ola-site'), '00000000-0000-0000-0000-00000000a8f0', 'other.example');
    raise exception 'two email setups for one website';
  exception when unique_violation then null;
  end;
  begin
    update public.magic_email_configurations set region = 'mars-1' where sending_domain = 'ola.example';
    raise exception 'unknown region accepted';
  exception when check_violation then null;
  end;
  begin
    update public.magic_email_configurations set records = '{}'::jsonb where sending_domain = 'ola.example';
    raise exception 'records must be an array';
  exception when check_violation then null;
  end;
  begin
    update public.magic_email_configurations set steps = '[]'::jsonb where sending_domain = 'ola.example';
    raise exception 'steps must be an object';
  exception when check_violation then null;
  end;
  begin
    update public.magic_email_configurations set last_error = repeat('x', 501) where sending_domain = 'ola.example';
    raise exception 'oversized last_error accepted';
  exception when check_violation then null;
  end;
  begin
    update public.magic_email_configurations set from_name = repeat('x', 81) where sending_domain = 'ola.example';
    raise exception 'oversized from_name accepted';
  exception when check_violation then null;
  end;
end $$;

-- Disconnecting Resend keeps the email setup (the website keeps sending).
delete from public.magic_provider_connections where id = '00000000-0000-0000-0000-00000000a8c0';
do $$
begin
  if (select connection_id from public.magic_email_configurations where sending_domain = 'ola.example') is not null then
    raise exception 'connection_id should be cleared, not the row deleted';
  end if;
end $$;

-- ── As Ola ─────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a8', true);

do $$
begin
  if (select count(*) from public.magic_email_configurations) <> 1 then raise exception 'Ola should see exactly her email setup'; end if;
  if exists (select 1 from public.magic_email_configurations where sending_domain = 'pip.example') then raise exception 'Ola can see Pip''s email setup'; end if;
  if exists (select 1 from public.magic_credentials) then raise exception 'members must never read credentials'; end if;
  begin
    update public.magic_email_configurations set status = 'verified' where sending_domain = 'ola.example';
    if exists (select 1 from public.magic_email_configurations where sending_domain = 'ola.example' and status = 'verified') then raise exception 'authenticated could mark email verified'; end if;
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.magic_email_configurations (account_id, project_id, sending_domain)
    values ((select account_id from public.magic_projects where slug = 'ola-site'), '00000000-0000-0000-0000-00000000a8f0', 'sneaky.example');
    raise exception 'authenticated could create an email setup';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
end $$;

reset role;
select 'email_rls: ok' as result;
