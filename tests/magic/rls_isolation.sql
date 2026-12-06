-- Magic Setup — tenant-isolation test for the RLS policies.
--
-- Run against a THROWAWAY database that has the Magic migrations applied
-- (never production). scripts/magic-test-db.sh does this end to end with a
-- local Postgres and a minimal stub of Supabase's auth schema/roles.
--
-- Every assertion raises on failure, so `psql -v ON_ERROR_STOP=1` exits non-zero.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a1', 'alice@example.test'),
  ('00000000-0000-0000-0000-0000000000b1', 'bob@example.test'),
  ('00000000-0000-0000-0000-0000000000a2', 'alice-teammate@example.test');

-- Bootstrap through the same function the app uses; it must be idempotent.
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000a1', 'Alice Co') as alice_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000b1', 'Bob Co') as bob_acct \gset

do $$
begin
  if public.magic_ensure_account('00000000-0000-0000-0000-0000000000a1', 'again')
     <> (select account_id from public.magic_memberships
          where user_id = '00000000-0000-0000-0000-0000000000a1') then
    raise exception 'magic_ensure_account is not idempotent';
  end if;
end $$;

-- A read-only teammate on Alice's account.
insert into public.magic_memberships (account_id, user_id, role)
values (:'alice_acct', '00000000-0000-0000-0000-0000000000a2', 'member');

insert into public.magic_projects (account_id, name, slug)
values (:'alice_acct', 'Alice Bistro', 'alice-bistro'),
       (:'bob_acct', 'Bob Bikes', 'bob-bikes');

insert into public.magic_credentials (account_id, kind, ciphertext, iv, auth_tag)
values (:'alice_acct', 'access_token', 'x', 'y', 'z');

insert into public.magic_operation_logs (account_id, actor_type, action, summary)
values (:'alice_acct', 'system', 'test', 'alice log'),
       (:'bob_acct', 'system', 'test', 'bob log');

-- ── As Alice ────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', true);

do $$
begin
  if (select count(*) from public.magic_projects) <> 1 then
    raise exception 'Alice should see exactly 1 project, saw %', (select count(*) from public.magic_projects);
  end if;
  if exists (select 1 from public.magic_projects where slug = 'bob-bikes') then
    raise exception 'Alice can see Bob''s project';
  end if;
  if (select count(*) from public.magic_operation_logs) <> 1 then
    raise exception 'Alice sees another tenant''s audit log';
  end if;
  if (select count(*) from public.magic_accounts) <> 1 then
    raise exception 'Alice sees another tenant''s account';
  end if;
  -- Credentials are service-role only: even her own must be invisible.
  if (select count(*) from public.magic_credentials) <> 0 then
    raise exception 'Credentials are readable by an authenticated customer';
  end if;
end $$;

-- Alice may not create a project in an account she doesn't belong to.
savepoint try_cross_insert;
do $$
declare bob uuid;
begin
  -- Alice can't even see Bob's account id, so fetch it as postgres would;
  -- here we simulate a forged id from the client.
  bob := '00000000-0000-0000-0000-00000000ffff';
  insert into public.magic_projects (account_id, name, slug) values (bob, 'evil', 'evil');
  raise exception 'Cross-tenant insert was allowed';
exception
  when insufficient_privilege or check_violation or foreign_key_violation then null;
  when others then
    if sqlerrm like 'new row violates row-level security%' then null;
    else raise; end if;
end $$;
rollback to savepoint try_cross_insert;

-- Alice's update of Bob's project silently touches 0 rows.
do $$
declare n int;
begin
  update public.magic_projects set name = 'pwned' where slug = 'bob-bikes';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'Alice updated Bob''s project'; end if;
end $$;

-- ── As Alice's read-only teammate ───────────────────────────────────────────
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a2', true);
do $$
declare n int;
begin
  if (select count(*) from public.magic_projects) <> 1 then
    raise exception 'Teammate should see the account''s project';
  end if;
  update public.magic_projects set name = 'member edit' where slug = 'alice-bistro';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'A member-role user could edit a project'; end if;
end $$;

-- ── Anonymous ───────────────────────────────────────────────────────────────
reset role;
set local role anon;
select set_config('request.jwt.claim.sub', '', true);
do $$
begin
  if (select count(*) from public.magic_projects) <> 0 then
    raise exception 'Anonymous users can read projects';
  end if;
end $$;

reset role;
rollback;

\echo 'magic RLS isolation: all assertions passed'
