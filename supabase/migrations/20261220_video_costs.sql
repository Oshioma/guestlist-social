-- Video editor: monthly running costs (admins only).
--
--  * video_usage       one row per worker job: processing time and the AI
--                      calls it made (tokens per provider/model). Written by
--                      the worker (service role); read by admins.
--  * video_cost_rates  editable prices used to turn usage into dollars.
--  * video_fixed_costs monthly plans typed in by hand (Supabase, Modal…).
--  * video_monthly_usage(months) / video_storage_usage(): totals for the page.
--
-- Idempotent: safe to run twice.

-- Admin = user_roles.role 'admin' (every staff member has a row; only
-- admins have this role).
create or replace function public.video_is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.user_roles where user_id = auth.uid() and role = 'admin');
$$;
revoke all on function public.video_is_admin() from public;
grant execute on function public.video_is_admin() to authenticated, service_role;

-- ── usage log ───────────────────────────────────────────────────────────
create table if not exists public.video_usage (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  job_id      uuid,
  kind        text,
  project_id  uuid,
  compute_s   numeric not null default 0 check (compute_s >= 0),
  cpu_cores   numeric not null default 4 check (cpu_cores >= 0),
  memory_gib  numeric not null default 8 check (memory_gib >= 0),
  ai          jsonb not null default '[]'::jsonb check (jsonb_typeof(ai) = 'array'),
  estimated   boolean not null default false,   -- rebuilt from history, not measured
  source_key  text                              -- de-duplicates the history backfill
);
create index if not exists video_usage_created_idx on public.video_usage (created_at);
create unique index if not exists video_usage_source_key_idx on public.video_usage (source_key) where source_key is not null;

alter table public.video_usage enable row level security;
drop policy if exists video_usage_admin_read on public.video_usage;
create policy video_usage_admin_read on public.video_usage
  for select to authenticated using (public.video_is_admin());
revoke insert, update, delete on public.video_usage from anon, authenticated;

-- ── prices ──────────────────────────────────────────────────────────────
create table if not exists public.video_cost_rates (
  key        text primary key,
  label      text not null,
  usd        numeric not null check (usd >= 0 and usd < 100000),
  unit       text not null,
  sort       int not null default 100,
  updated_at timestamptz not null default now()
);
alter table public.video_cost_rates enable row level security;
drop policy if exists video_cost_rates_admin_read on public.video_cost_rates;
create policy video_cost_rates_admin_read on public.video_cost_rates
  for select to authenticated using (public.video_is_admin());
drop policy if exists video_cost_rates_admin_update on public.video_cost_rates;
create policy video_cost_rates_admin_update on public.video_cost_rates
  for update to authenticated using (public.video_is_admin()) with check (public.video_is_admin());
revoke insert, delete on public.video_cost_rates from anon, authenticated;

-- List prices, Dec 2026. Editable on the costs page; keys:
--   ai:<provider>:<model|*>:<input|output|cache_read>  per million tokens
--   ai:claude:*:web_search                            per search
--   modal:core_hour / modal:gib_hour                   processing
--   storage:gb_month                                   Supabase storage
insert into public.video_cost_rates (key, label, usd, unit, sort) values
  ('ai:gemini:*:input',            'Gemini: input',                1.50,  'per million tokens', 10),
  ('ai:gemini:*:output',           'Gemini: output',               9.00,  'per million tokens', 11),
  ('ai:gemini:*:cache_read',       'Gemini: cached input',         0.15,  'per million tokens', 12),
  ('ai:claude:*:input',            'Claude: input',                4.00,  'per million tokens', 20),
  ('ai:claude:*:output',           'Claude: output',               20.00, 'per million tokens', 21),
  ('ai:claude:*:cache_read',       'Claude: cached input',         0.20,  'per million tokens', 22),
  ('ai:claude:*:web_search',       'Claude: web search',           0.01,  'per search',         23),
  ('modal:core_hour',              'Modal: processing (CPU)',      0.047, 'per core-hour',      30),
  ('modal:gib_hour',               'Modal: processing (memory)',   0.008, 'per GiB-hour',       31),
  ('storage:gb_month',             'Supabase: video storage',      0.021, 'per GB a month',     40)
on conflict (key) do nothing;

-- ── fixed monthly plans ─────────────────────────────────────────────────
create table if not exists public.video_fixed_costs (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(btrim(name)) between 1 and 80),
  monthly_usd numeric not null check (monthly_usd >= 0 and monthly_usd < 100000),
  note        text not null default '' check (length(note) <= 300),
  started_on  date not null default (date_trunc('month', now()))::date,
  ended_on    date,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (ended_on is null or ended_on >= started_on)
);
alter table public.video_fixed_costs enable row level security;
drop policy if exists video_fixed_costs_admin on public.video_fixed_costs;
create policy video_fixed_costs_admin on public.video_fixed_costs
  for all to authenticated using (public.video_is_admin()) with check (public.video_is_admin());

-- ── totals for the page ─────────────────────────────────────────────────
-- One row per month and provider/model. Processing time comes back as
-- provider 'modal', model 'processing'.
create or replace function public.video_monthly_usage(p_months int default 12)
returns table (
  month date, provider text, model text,
  requests bigint, input_tokens bigint, output_tokens bigint, cache_read_tokens bigint, web_searches bigint,
  core_hours numeric, gib_hours numeric, estimated boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.video_is_admin() then
    raise exception 'Only admins can see running costs' using errcode = '42501';
  end if;
  return query
  with u as (
    select * from public.video_usage
    where created_at >= date_trunc('month', now()) - make_interval(months => greatest(1, least(p_months, 36)) - 1)
  )
  select date_trunc('month', u.created_at)::date, 'modal'::text, 'processing'::text,
         count(*)::bigint, 0::bigint, 0::bigint, 0::bigint, 0::bigint,
         round(sum(u.compute_s * u.cpu_cores) / 3600, 4), round(sum(u.compute_s * u.memory_gib) / 3600, 4),
         bool_or(u.estimated)
  from u where u.compute_s > 0
  group by 1
  union all
  select date_trunc('month', u.created_at)::date, coalesce(a ->> 'provider', 'unknown'), coalesce(a ->> 'model', 'unknown'),
         sum(coalesce((a ->> 'requests')::bigint, 0))::bigint,
         sum(coalesce((a ->> 'input_tokens')::bigint, 0))::bigint,
         sum(coalesce((a ->> 'output_tokens')::bigint, 0))::bigint,
         sum(coalesce((a ->> 'cache_read_tokens')::bigint, 0))::bigint,
         sum(coalesce((a ->> 'web_searches')::bigint, 0))::bigint,
         0::numeric, 0::numeric, bool_or(u.estimated)
  from u, jsonb_array_elements(u.ai) a
  group by 1, 2, 3
  order by 1 desc, 2, 3;
end;
$$;
revoke all on function public.video_monthly_usage(int) from public;
grant execute on function public.video_monthly_usage(int) to authenticated;

-- What the video buckets hold right now.
create or replace function public.video_storage_usage()
returns table (bucket text, bytes bigint, files bigint)
language plpgsql
stable
security definer
set search_path = public, storage
as $$
begin
  if not public.video_is_admin() then
    raise exception 'Only admins can see running costs' using errcode = '42501';
  end if;
  return query
  select o.bucket_id::text, coalesce(sum((o.metadata ->> 'size')::bigint), 0)::bigint, count(*)::bigint
  from storage.objects o
  where o.bucket_id like 'video-%'
  group by 1
  order by 1;
end;
$$;
revoke all on function public.video_storage_usage() from public;
grant execute on function public.video_storage_usage() to authenticated;

-- ── history (estimated) ─────────────────────────────────────────────────
-- AI calls recorded before the worker logged usage. (Processing time can't
-- be rebuilt: finished jobs don't keep their start time.)
-- Gemini calls from each file's last analysis.
insert into public.video_usage (created_at, kind, project_id, compute_s, ai, estimated, source_key)
select coalesce((a.metadata -> 'analysis' ->> 'at')::timestamptz, a.analysed_at, a.created_at), 'analyse', a.project_id, 0,
       jsonb_build_array(jsonb_build_object(
         'provider', 'gemini', 'model', 'gemini-3.5-flash',
         'requests', coalesce((a.metadata -> 'analysis' -> 'vision_usage' ->> 'requests')::bigint, 0),
         'input_tokens', coalesce((a.metadata -> 'analysis' -> 'vision_usage' ->> 'input_tokens')::bigint, 0),
         'output_tokens', coalesce((a.metadata -> 'analysis' -> 'vision_usage' ->> 'output_tokens')::bigint, 0))),
       true, 'asset:' || a.id
from public.video_assets a
where a.metadata -> 'analysis' -> 'vision_usage' is not null
on conflict do nothing;

-- Claude calls from each project's last brief check and plan.
insert into public.video_usage (created_at, kind, project_id, compute_s, ai, estimated, source_key)
select coalesce((src.usage_at)::timestamptz, p.created_at), src.kind, p.id, 0,
       jsonb_build_array(jsonb_build_object(
         'provider', 'claude', 'model', 'claude-opus-5-5',
         'requests', coalesce((src.usage ->> 'requests')::bigint, 0),
         'input_tokens', coalesce((src.usage ->> 'input_tokens')::bigint, 0),
         'output_tokens', coalesce((src.usage ->> 'output_tokens')::bigint, 0),
         'cache_read_tokens', coalesce((src.usage ->> 'cache_read_tokens')::bigint, 0))),
       true, src.kind || ':' || p.id
from public.video_projects p
cross join lateral (values
  ('match', p.analysis -> 'llm_usage', p.analysis ->> 'generated_at'),
  ('plan',  p.plan -> 'llm_usage',     p.plan ->> 'generated_at')
) as src(kind, usage, usage_at)
where src.usage is not null and jsonb_typeof(src.usage) = 'object'
on conflict do nothing;
