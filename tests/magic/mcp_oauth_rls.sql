-- Magic Setup Stage 2 — the MCP OAuth tables must be invisible to browsers.
--
-- clients / auth codes / tokens: no access at all for anon or authenticated.
-- grants: a user can read only their own, and can't write any.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000c1', 'carol@example.test'),
  ('00000000-0000-0000-0000-0000000000d1', 'dave@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000c1', 'Carol Co') as carol_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000d1', 'Dave Co') as dave_acct \gset

insert into public.magic_mcp_clients (client_id, client_name, redirect_uris)
values ('mgc_client_test', 'Claude', array['https://claude.ai/api/mcp/auth_callback']);

-- Secret/no-secret consistency is enforced.
do $$
begin
  begin
    insert into public.magic_mcp_clients (client_id, redirect_uris, token_endpoint_auth_method)
    values ('mgc_client_bad', array['https://a.test/cb'], 'client_secret_post');
    raise exception 'a confidential client without a secret hash was accepted';
  exception when check_violation then null;
  end;
end $$;

insert into public.magic_mcp_grants (id, client_id, client_name, redirect_host, user_id, account_id, scope) values
  ('00000000-0000-0000-0000-00000000c0c0', 'mgc_client_test', 'Claude', 'claude.ai', '00000000-0000-0000-0000-0000000000c1', :'carol_acct', 'magic:read magic:write'),
  ('00000000-0000-0000-0000-00000000d0d0', 'mgc_client_test', 'Claude', 'claude.ai', '00000000-0000-0000-0000-0000000000d1', :'dave_acct', 'magic:read');

insert into public.magic_mcp_auth_codes (code_hash, grant_id, client_id, redirect_uri, code_challenge, scope, resource, expires_at)
values ('h-code', '00000000-0000-0000-0000-00000000c0c0', 'mgc_client_test', 'https://claude.ai/api/mcp/auth_callback', 'c', 'magic:read', 'https://x.test/api/magic/mcp', now() - interval '2 days');

insert into public.magic_mcp_tokens (token_hash, kind, grant_id, client_id, family_id, scope, resource, expires_at) values
  ('h-live', 'access', '00000000-0000-0000-0000-00000000c0c0', 'mgc_client_test', gen_random_uuid(), 'magic:read', 'https://x.test/api/magic/mcp', now() + interval '1 hour'),
  ('h-old', 'refresh', '00000000-0000-0000-0000-00000000c0c0', 'mgc_client_test', gen_random_uuid(), 'magic:read', 'https://x.test/api/magic/mcp', now() - interval '2 days');

-- ── As Carol (authenticated) ────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000c1', true);

do $$
declare t text;
begin
  if (select count(*) from public.magic_mcp_grants) <> 1 then
    raise exception 'Carol should see exactly her own grant, saw %', (select count(*) from public.magic_mcp_grants);
  end if;
  if exists (select 1 from public.magic_mcp_grants where user_id <> auth.uid()) then
    raise exception 'Carol can see another user''s grant';
  end if;

  foreach t in array array['magic_mcp_clients', 'magic_mcp_auth_codes', 'magic_mcp_tokens'] loop
    begin
      execute format('select count(*) from public.%I', t);
      raise exception 'authenticated can read %', t;
    exception when insufficient_privilege then null;
    end;
  end loop;

  begin
    update public.magic_mcp_grants set revoked_at = null, scope = 'magic:read magic:write';
    raise exception 'authenticated can update grants';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.magic_mcp_grants (client_id, client_name, redirect_host, user_id, account_id, scope)
    values ('mgc_client_test', 'x', 'x', auth.uid(), (select account_id from public.magic_memberships limit 1), 'magic:write');
    raise exception 'authenticated can insert grants';
  exception when insufficient_privilege then null;
  end;
end $$;

-- ── As anon ─────────────────────────────────────────────────────────────────
reset role;
set local role anon;
select set_config('request.jwt.claim.sub', '', true);
do $$
begin
  if (select count(*) from public.magic_mcp_grants) <> 0 then
    raise exception 'anon can see grants';
  end if;
  begin
    perform 1 from public.magic_mcp_tokens;
    raise exception 'anon can read tokens';
  exception when insufficient_privilege then null;
  end;
end $$;

-- ── Retention ───────────────────────────────────────────────────────────────
reset role;
select public.magic_mcp_purge_expired();
do $$
begin
  if exists (select 1 from public.magic_mcp_auth_codes where code_hash = 'h-code') then
    raise exception 'expired auth code was not purged';
  end if;
  if exists (select 1 from public.magic_mcp_tokens where token_hash = 'h-old') then
    raise exception 'expired token was not purged';
  end if;
  if not exists (select 1 from public.magic_mcp_tokens where token_hash = 'h-live') then
    raise exception 'live token was purged';
  end if;
end $$;

-- Deleting an account removes its grants and their tokens.
delete from public.magic_accounts where id = :'carol_acct';
do $$
begin
  if exists (select 1 from public.magic_mcp_grants where id = '00000000-0000-0000-0000-00000000c0c0')
     or exists (select 1 from public.magic_mcp_tokens where token_hash = 'h-live') then
    raise exception 'account deletion left MCP grants or tokens behind';
  end if;
end $$;

rollback;
\echo 'mcp_oauth_rls: all assertions passed'
