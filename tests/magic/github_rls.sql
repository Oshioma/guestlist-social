-- Magic Setup Stage 3 — GitHub installations, credentials and OAuth states.
--
-- installations: members read only their own account's rows; nobody but the
--   service role writes.
-- credentials / oauth states: invisible to browsers.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000e1', 'erin@example.test'),
  ('00000000-0000-0000-0000-0000000000f1', 'frank@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000e1', 'Erin Co') as erin_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000f1', 'Frank Co') as frank_acct \gset

insert into public.magic_provider_connections (id, account_id, provider, status, external_account_id, external_account_name)
values
  ('00000000-0000-0000-0000-00000000e0c0', :'erin_acct', 'github', 'connected', '101', 'erin'),
  ('00000000-0000-0000-0000-00000000f0c0', :'frank_acct', 'github', 'connected', '202', 'frank');

insert into public.magic_provider_installations (account_id, connection_id, provider, external_id, target_type, target_login)
values
  (:'erin_acct', '00000000-0000-0000-0000-00000000e0c0', 'github', '9001', 'User', 'erin'),
  (:'frank_acct', '00000000-0000-0000-0000-00000000f0c0', 'github', '9002', 'User', 'frank');

-- Same installation id can be recorded for two Magic accounts (shared org), but only once per account.
insert into public.magic_provider_installations (account_id, provider, external_id, target_type, target_login)
values (:'frank_acct', 'github', '9001', 'Organization', 'shared-org');
do $$
begin
  begin
    insert into public.magic_provider_installations (account_id, provider, external_id)
    values ((select account_id from public.magic_provider_installations where external_id = '9002'), 'github', '9002');
    raise exception 'duplicate installation per account accepted';
  exception when unique_violation then null;
  end;
  begin
    insert into public.magic_provider_installations (account_id, provider, external_id)
    values ((select account_id from public.magic_provider_installations where external_id = '9002'), 'gitlab', '1');
    raise exception 'non-github provider accepted';
  exception when check_violation then null;
  end;
end $$;

-- The new columns exist.
update public.magic_provider_connections set refresh_lock_until = now() + interval '30 seconds' where id = '00000000-0000-0000-0000-00000000e0c0';
insert into public.magic_oauth_states (state_hash, account_id, user_id, provider, mode)
values ('h-state', :'erin_acct', '00000000-0000-0000-0000-0000000000e1', 'github', 'install');

-- ── As Erin ────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000e1', true);

do $$
declare t text; n bigint;
begin
  if (select count(*) from public.magic_provider_installations) <> 1 then
    raise exception 'Erin should see exactly 1 installation, saw %', (select count(*) from public.magic_provider_installations);
  end if;
  if exists (select 1 from public.magic_provider_installations where target_login <> 'erin') then
    raise exception 'Erin can see another account''s installation';
  end if;

  begin
    insert into public.magic_provider_installations (account_id, provider, external_id)
    values ((select account_id from public.magic_provider_installations limit 1), 'github', '7777');
    raise exception 'authenticated could insert an installation';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.magic_provider_installations set status = 'deleted';
    raise exception 'authenticated could update installations';
  exception when insufficient_privilege then null;
  end;
  begin
    delete from public.magic_provider_installations;
    raise exception 'authenticated could delete installations';
  exception when insufficient_privilege then null;
  end;

  -- Either no privilege at all, or RLS with no policy (zero rows) is acceptable.
  foreach t in array array['magic_credentials', 'magic_oauth_states'] loop
    begin
      execute format('select count(*) from public.%I', t) into n;
      if n > 0 then
        raise exception 'authenticated can read % rows of %', n, t;
      end if;
    exception when insufficient_privilege then null;
    end;
  end loop;
end $$;

reset role;

-- Purge removes stale states and old webhook ids, keeps fresh ones.
insert into public.magic_oauth_states (state_hash, account_id, user_id, provider, expires_at)
values ('h-old', :'erin_acct', '00000000-0000-0000-0000-0000000000e1', 'github', now() - interval '2 days');
insert into public.magic_webhook_events (provider, event_id, received_at) values
  ('github', 'old-delivery', now() - interval '40 days'),
  ('github', 'new-delivery', now());
select public.magic_github_purge_expired();
do $$
begin
  if exists (select 1 from public.magic_oauth_states where state_hash = 'h-old') then raise exception 'stale state not purged'; end if;
  if not exists (select 1 from public.magic_oauth_states where state_hash = 'h-state') then raise exception 'fresh state purged'; end if;
  if exists (select 1 from public.magic_webhook_events where event_id = 'old-delivery') then raise exception 'old webhook id not purged'; end if;
  if not exists (select 1 from public.magic_webhook_events where event_id = 'new-delivery') then raise exception 'recent webhook id purged'; end if;
end $$;

-- Browsers can't run the purge.
set local role authenticated;
do $$
begin
  begin
    perform public.magic_github_purge_expired();
    raise exception 'authenticated can call the purge';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

select 'github_rls: ok' as result;
rollback;
