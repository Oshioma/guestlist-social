-- Magic Setup Stage 9: commercial launch.
--
-- * magic_subscriptions gains a complimentary plan (granted by platform
--   support, with a reason and an optional end date), the Stripe price it is
--   billed on and when Stripe last told us about it. Customers still can't
--   write the table: only the Stripe webhook and audited support tools do,
--   both with the service role.
-- * plan_id values are constrained to the plan catalogue, and customers can
--   only update their workspace's name (previously the owner update policy
--   let an owner set magic_accounts.plan_id themselves).
-- * Usage events are bounded (event name length, quantity) and indexed for
--   the admin "last 30 days" view.
-- * magic_usage_top(since) aggregates usage for the platform admin page
--   without shipping every row to the app. Service role only.
-- * magic_prune_usage() + pg_cron job "magic-usage-retention-daily": usage
--   events older than 400 days and processed webhook receipts older than 90
--   days are deleted. Pure SQL, scheduled in Supabase.

begin;

alter table public.magic_subscriptions
  add column if not exists comp_plan_id    text,
  add column if not exists comp_until      timestamptz,
  add column if not exists comp_reason     text,
  add column if not exists comp_granted_by uuid references auth.users(id) on delete set null,
  add column if not exists stripe_price_id text,
  add column if not exists canceled_at     timestamptz,
  add column if not exists last_event_at   timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'magic_subscriptions_plan_id_check') then
    alter table public.magic_subscriptions
      add constraint magic_subscriptions_plan_id_check check (plan_id in ('free', 'builder', 'agency'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_subscriptions_comp_plan_check') then
    alter table public.magic_subscriptions
      add constraint magic_subscriptions_comp_plan_check check (comp_plan_id is null or comp_plan_id in ('builder', 'agency'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_subscriptions_comp_reason_check') then
    alter table public.magic_subscriptions
      add constraint magic_subscriptions_comp_reason_check check (
        (comp_plan_id is null) or (comp_reason is not null and char_length(comp_reason) between 3 and 500)
      );
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_accounts_plan_id_check') then
    alter table public.magic_accounts
      add constraint magic_accounts_plan_id_check check (plan_id in ('free', 'builder', 'agency'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_usage_events_event_check') then
    alter table public.magic_usage_events
      add constraint magic_usage_events_event_check check (char_length(event) between 1 and 100);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_usage_events_quantity_check') then
    alter table public.magic_usage_events
      add constraint magic_usage_events_quantity_check check (quantity between 1 and 1000000);
  end if;
end
$$;

-- Owners may rename their workspace, nothing else: plan_id on the account row
-- counts towards the effective plan, so a customer must never be able to set
-- it (before this, the owner update policy allowed any column).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke update on public.magic_accounts from authenticated;
    grant update (name) on public.magic_accounts to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke update on public.magic_accounts from anon;
  end if;
end
$$;

create index if not exists magic_usage_events_created_idx on public.magic_usage_events (created_at desc);
create index if not exists magic_webhook_events_received_idx on public.magic_webhook_events (received_at);
create index if not exists magic_subscriptions_canceled_idx on public.magic_subscriptions (canceled_at) where canceled_at is not null;

-- Usage totals per event since a point in time (admin page). Service role only.
create or replace function public.magic_usage_top(p_since timestamptz, p_limit integer default 15)
returns table (event text, total bigint, accounts bigint)
language sql
stable
security definer
set search_path = public
as $$
  select u.event, sum(u.quantity)::bigint as total, count(distinct u.account_id)::bigint as accounts
    from public.magic_usage_events u
   where u.created_at >= p_since
   group by u.event
   order by total desc
   limit least(greatest(coalesce(p_limit, 15), 1), 100);
$$;

create or replace function public.magic_prune_usage()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.magic_usage_events where created_at < now() - interval '400 days';
  delete from public.magic_webhook_events
   where received_at < now() - interval '90 days' and status in ('processed', 'ignored');
end;
$$;

revoke all on function public.magic_usage_top(timestamptz, integer) from public;
revoke all on function public.magic_prune_usage() from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.magic_usage_top(timestamptz, integer) from anon;
    revoke all on function public.magic_prune_usage() from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on function public.magic_usage_top(timestamptz, integer) from authenticated;
    revoke all on function public.magic_prune_usage() from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.magic_usage_top(timestamptz, integer) to service_role;
  end if;
end
$$;

commit;

-- Supabase-side schedule (outside the transaction so a missing extension
-- can't roll back the schema above). Pure SQL: no app round trip needed.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('magic-usage-retention-daily', '17 4 * * *', $cron$select public.magic_prune_usage()$cron$);
  end if;
end
$$;
