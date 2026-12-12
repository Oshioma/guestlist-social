-- ---------------------------------------------------------------------------
-- Magic Setup — Stage 7a: domains on Vercel.
--
--   * magic_domains gains what the domain service records after each check:
--     the Vercel project and connection it was added through, the exact DNS
--     records still needed (`instructions`), the redirect status code and the
--     last problem. Rows stay service-role written; members read them.
--   * magic_domain_orders: domains bought through the Vercel registrar. A row
--     is written as `submitting` BEFORE Vercel is asked to buy, so a crash
--     can't lead to a second purchase: an order that never got an id is
--     reconciled against Vercel, never retried blindly. One approval → at most
--     one order; one live order per domain per account.
--   * At most one pending "buy a domain" approval per website.
--
-- Additive only. Idempotent. Depends on 20261206 + 20261210.
-- ---------------------------------------------------------------------------

begin;

alter table public.magic_domains
  add column if not exists connection_id uuid references public.magic_provider_connections(id) on delete set null,
  add column if not exists vercel_project_id text,
  add column if not exists redirect_status_code integer,
  add column if not exists instructions jsonb not null default '[]'::jsonb,
  add column if not exists last_error text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'magic_domains_last_error_len') then
    alter table public.magic_domains add constraint magic_domains_last_error_len check (last_error is null or length(last_error) <= 500);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_domains_redirect_code') then
    alter table public.magic_domains add constraint magic_domains_redirect_code check (redirect_status_code is null or redirect_status_code in (301, 302, 307, 308));
  end if;
end
$$;

create table if not exists public.magic_domain_orders (
  id              uuid primary key default gen_random_uuid(),
  account_id      uuid not null references public.magic_accounts(id) on delete cascade,
  project_id      uuid references public.magic_projects(id) on delete set null,
  approval_id     uuid references public.magic_approvals(id) on delete set null,
  connection_id   uuid references public.magic_provider_connections(id) on delete set null,
  domain          text not null check (domain ~ '^[a-z0-9.-]{3,253}$'),
  years           integer not null default 1 check (years between 1 and 10),
  price           numeric(10, 2) not null check (price > 0),
  currency        text not null default 'USD',
  auto_renew      boolean not null default true,
  provider_order_id text,
  status          text not null default 'submitting' check (status in ('submitting', 'pending', 'completed', 'failed', 'unknown')),
  error           text check (error is null or length(error) <= 500),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index if not exists magic_domain_orders_one_per_approval
  on public.magic_domain_orders (approval_id) where approval_id is not null;
create unique index if not exists magic_domain_orders_one_live
  on public.magic_domain_orders (account_id, domain) where status in ('submitting', 'pending', 'unknown');
create index if not exists magic_domain_orders_project_idx on public.magic_domain_orders (project_id, created_at desc);

drop trigger if exists magic_domain_orders_touch on public.magic_domain_orders;
create trigger magic_domain_orders_touch before update on public.magic_domain_orders
  for each row execute function public.magic_touch_updated_at();

alter table public.magic_domain_orders enable row level security;
drop policy if exists magic_domain_orders_member_select on public.magic_domain_orders;
create policy magic_domain_orders_member_select on public.magic_domain_orders
  for select to authenticated
  using (account_id in (select public.magic_account_ids()));

create unique index if not exists magic_approvals_one_pending_domain_buy
  on public.magic_approvals (project_id, action)
  where status = 'pending' and action = 'vercel.buy_domain';

commit;
