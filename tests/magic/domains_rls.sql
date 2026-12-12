-- Magic Setup Stage 7a — domains and domain purchases.
--
-- * One order per approval; one live (submitting/pending/unknown) order per
--   domain per account, so a double click can never buy twice.
-- * At most one pending "buy a domain" request per website.
-- * Members read their own domains and orders, never another account's, and
--   can't write either.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a7', 'mia@example.test'),
  ('00000000-0000-0000-0000-0000000000b7', 'ned@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000a7', 'Mia Co') as mia_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000b7', 'Ned Co') as ned_acct \gset

insert into public.magic_projects (id, account_id, name, slug) values
  ('00000000-0000-0000-0000-00000000a7f0', :'mia_acct', 'Mia site', 'mia-site'),
  ('00000000-0000-0000-0000-00000000b7f0', :'ned_acct', 'Ned site', 'ned-site');

insert into public.magic_domains (account_id, project_id, hostname, workflow, is_canonical, instructions, redirect_status_code) values
  (:'mia_acct', '00000000-0000-0000-0000-00000000a7f0', 'mia.example', 'external_dns', true, '[{"type":"A","host":"@","fqdn":"mia.example","value":"203.0.113.7","purpose":"x"}]', null),
  (:'mia_acct', '00000000-0000-0000-0000-00000000a7f0', 'www.mia.example', 'external_dns', false, '[]', 308),
  (:'ned_acct', '00000000-0000-0000-0000-00000000b7f0', 'ned.example', 'vercel_dns', true, '[]', null);

do $$
begin
  begin
    update public.magic_domains set redirect_status_code = 200 where hostname = 'www.mia.example';
    raise exception 'bad redirect code accepted';
  exception when check_violation then null;
  end;
  begin
    update public.magic_domains set last_error = repeat('x', 501) where hostname = 'mia.example';
    raise exception 'oversized last_error accepted';
  exception when check_violation then null;
  end;
end $$;

insert into public.magic_approvals (id, account_id, project_id, action, risk, summary, plan) values
  ('00000000-0000-0000-0000-00000000a7a1', :'mia_acct', '00000000-0000-0000-0000-00000000a7f0', 'vercel.buy_domain', 'high', 'Buy mia.shop', '{}');
do $$
begin
  begin
    insert into public.magic_approvals (account_id, project_id, action, risk, summary, plan)
    values ((select account_id from public.magic_projects where slug = 'mia-site'), '00000000-0000-0000-0000-00000000a7f0', 'vercel.buy_domain', 'high', 'Buy again', '{}');
    raise exception 'two pending purchase requests for one website';
  exception when unique_violation then null;
  end;
end $$;

insert into public.magic_domain_orders (id, account_id, project_id, approval_id, domain, price, status) values
  ('00000000-0000-0000-0000-00000000a7b1', :'mia_acct', '00000000-0000-0000-0000-00000000a7f0', '00000000-0000-0000-0000-00000000a7a1', 'mia.shop', 11.25, 'submitting'),
  ('00000000-0000-0000-0000-00000000b7b1', :'ned_acct', '00000000-0000-0000-0000-00000000b7f0', null, 'ned.shop', 20, 'completed');

do $$
begin
  begin
    insert into public.magic_domain_orders (account_id, project_id, approval_id, domain, price)
    values ((select account_id from public.magic_projects where slug = 'mia-site'), '00000000-0000-0000-0000-00000000a7f0', '00000000-0000-0000-0000-00000000a7a1', 'other.shop', 5);
    raise exception 'two orders for one approval';
  exception when unique_violation then null;
  end;
  begin
    insert into public.magic_domain_orders (account_id, project_id, domain, price, status)
    values ((select account_id from public.magic_projects where slug = 'mia-site'), '00000000-0000-0000-0000-00000000a7f0', 'mia.shop', 11.25, 'pending');
    raise exception 'two live orders for one domain';
  exception when unique_violation then null;
  end;
  begin
    insert into public.magic_domain_orders (account_id, domain, price) values ((select account_id from public.magic_projects where slug = 'mia-site'), 'free.shop', 0);
    raise exception 'zero price accepted';
  exception when check_violation then null;
  end;
end $$;
-- A failed order frees the domain for a new attempt.
update public.magic_domain_orders set status = 'failed' where id = '00000000-0000-0000-0000-00000000a7b1';
insert into public.magic_domain_orders (account_id, project_id, domain, price, status)
values (:'mia_acct', '00000000-0000-0000-0000-00000000a7f0', 'mia.shop', 11.25, 'pending');

-- ── As Mia ─────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a7', true);

do $$
begin
  if (select count(*) from public.magic_domains) <> 2 then raise exception 'Mia should see her 2 domains'; end if;
  if (select count(*) from public.magic_domain_orders) <> 2 then raise exception 'Mia should see her 2 orders'; end if;
  if exists (select 1 from public.magic_domain_orders where domain = 'ned.shop') then raise exception 'Mia can see Ned''s order'; end if;
  begin
    update public.magic_domain_orders set status = 'completed' where domain = 'mia.shop';
    if exists (select 1 from public.magic_domain_orders where domain = 'mia.shop' and status = 'completed') then raise exception 'authenticated could change an order'; end if;
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.magic_domain_orders (account_id, domain, price) values ((select account_id from public.magic_projects where slug = 'mia-site'), 'sneaky.shop', 1);
    raise exception 'authenticated could create an order';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
  begin
    update public.magic_domains set verification_status = 'verified' where hostname = 'mia.example';
    if exists (select 1 from public.magic_domains where hostname = 'mia.example' and verification_status = 'verified') then raise exception 'authenticated could mark a domain connected'; end if;
  exception when insufficient_privilege then null;
  end;
end $$;

reset role;
select 'domains_rls: ok' as result;
