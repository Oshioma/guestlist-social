-- Magic Setup Stage 9: subscriptions, usage, comp plans.
--
-- * Members read their own subscription and usage, never another account's.
-- * Customers can't write subscriptions (no self-upgrade) or usage events.
-- * Plan ids are constrained; a comp plan needs a reason.
-- * magic_usage_top and magic_prune_usage are service-only; pruning drops
--   old usage and old processed webhook receipts only.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a9', 'ann9@example.test'),
  ('00000000-0000-0000-0000-0000000000b9', 'ben9@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000a9', 'Ann Nine') as ann_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000b9', 'Ben Nine') as ben_acct \gset

insert into public.magic_subscriptions (account_id, plan_id, status, stripe_customer_id) values
  (:'ann_acct', 'builder', 'active', 'cus_test_ann9'),
  (:'ben_acct', 'free', 'canceled', 'cus_test_ben9')
on conflict (account_id) do update set plan_id = excluded.plan_id, status = excluded.status, stripe_customer_id = excluded.stripe_customer_id;

insert into public.magic_usage_events (account_id, event, quantity, created_at) values
  (:'ann_acct', 'mcp:magic_list_projects', 3, now()),
  (:'ann_acct', 'mcp:magic_list_projects', 1, now() - interval '500 days'),
  (:'ben_acct', 'mcp:magic_get_project', 2, now());

insert into public.magic_webhook_events (provider, event_id, event_type, status, received_at) values
  ('stripe', 'evt_old_processed', 'customer.subscription.updated', 'processed', now() - interval '120 days'),
  ('stripe', 'evt_old_failed', 'customer.subscription.updated', 'failed', now() - interval '120 days'),
  ('stripe', 'evt_new', 'customer.subscription.updated', 'processed', now());

-- Constraints (as the table owner).
do $$
begin
  begin
    update public.magic_subscriptions set plan_id = 'platinum' where stripe_customer_id = 'cus_test_ann9';
    raise exception 'unknown plan accepted';
  exception when check_violation then null;
  end;
  begin
    update public.magic_subscriptions set comp_plan_id = 'agency', comp_reason = null where stripe_customer_id = 'cus_test_ann9';
    raise exception 'comp plan without a reason accepted';
  exception when check_violation then null;
  end;
  begin
    update public.magic_subscriptions set comp_plan_id = 'free', comp_reason = 'nope' where stripe_customer_id = 'cus_test_ann9';
    raise exception 'free comp plan accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.magic_usage_events (account_id, event) values
      ((select account_id from public.magic_subscriptions where stripe_customer_id = 'cus_test_ann9'), repeat('x', 101));
    raise exception 'oversized usage event accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.magic_usage_events (account_id, event, quantity) values
      ((select account_id from public.magic_subscriptions where stripe_customer_id = 'cus_test_ann9'), 'x', 0);
    raise exception 'zero quantity accepted';
  exception when check_violation then null;
  end;
end $$;

update public.magic_subscriptions set comp_plan_id = 'agency', comp_reason = 'Launch partner', comp_until = now() + interval '30 days'
 where stripe_customer_id = 'cus_test_ben9';

-- ── As Ann ─────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a9', true);

do $$
begin
  if (select count(*) from public.magic_subscriptions) <> 1 then raise exception 'Ann should see exactly her subscription'; end if;
  if exists (select 1 from public.magic_subscriptions where stripe_customer_id = 'cus_test_ben9') then raise exception 'Ann can see Ben''s subscription'; end if;
  if (select count(*) from public.magic_usage_events) <> 2 then raise exception 'Ann should see exactly her usage'; end if;
  if exists (select 1 from public.magic_usage_events where event = 'mcp:magic_get_project') then raise exception 'Ann can see Ben''s usage'; end if;

  update public.magic_subscriptions set plan_id = 'agency', comp_plan_id = 'agency', comp_reason = 'self-upgrade';
  begin
    update public.magic_accounts set plan_id = 'agency';
    raise exception 'an owner could set their own account plan';
  exception when insufficient_privilege then null;
  end;
  update public.magic_accounts set name = 'Ann Nine Renamed';
  begin
    insert into public.magic_usage_events (account_id, event)
    values ((select account_id from public.magic_subscriptions limit 1), 'forged');
    raise exception 'authenticated could write usage';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
  begin
    perform public.magic_usage_top(now() - interval '30 days');
    raise exception 'authenticated could read platform usage';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
  begin
    perform public.magic_prune_usage();
    raise exception 'authenticated could run usage pruning';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
end $$;

reset role;

do $$
begin
  if exists (select 1 from public.magic_subscriptions where stripe_customer_id = 'cus_test_ann9' and (plan_id <> 'builder' or comp_plan_id is not null)) then
    raise exception 'a customer changed their own subscription';
  end if;
  if exists (select 1 from public.magic_accounts where name like 'Ann Nine%' and plan_id <> 'free') then
    raise exception 'a customer changed their own account plan';
  end if;
  if not exists (select 1 from public.magic_accounts where name = 'Ann Nine Renamed') then
    raise exception 'an owner can no longer rename their workspace';
  end if;
  if (select total from public.magic_usage_top(now() - interval '30 days') where event = 'mcp:magic_list_projects') <> 3 then
    raise exception 'usage totals wrong';
  end if;
end $$;

select public.magic_prune_usage();

do $$
begin
  if exists (select 1 from public.magic_usage_events where created_at < now() - interval '400 days') then raise exception 'old usage not pruned'; end if;
  if (select count(*) from public.magic_usage_events) <> 2 then raise exception 'recent usage was pruned'; end if;
  if exists (select 1 from public.magic_webhook_events where event_id = 'evt_old_processed') then raise exception 'old processed webhook kept'; end if;
  if not exists (select 1 from public.magic_webhook_events where event_id = 'evt_old_failed') then raise exception 'failed webhook receipt pruned (kept for investigation)'; end if;
  if not exists (select 1 from public.magic_webhook_events where event_id = 'evt_new') then raise exception 'recent webhook pruned'; end if;
end $$;

rollback;
select 'stage9_commercial: ok' as result;
