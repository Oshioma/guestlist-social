-- Minimal stand-in for the Supabase pieces the video migration touches.
-- Test use only — never run against a real Supabase project.
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key default gen_random_uuid(), email text);
create or replace function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
grant usage on schema public, auth to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;

-- Existing app tables the migration references.
create table if not exists public.clients (id bigserial primary key, name text);
create table if not exists public.user_roles (user_id uuid primary key, role text);
create table if not exists public.cron_runtime_config (key text primary key, value text not null default '', updated_at timestamptz default now());
grant select on public.user_roles to authenticated;

-- storage / cron / net stand-ins (pg_cron and pg_net aren't installed locally).
create schema if not exists storage;
create table if not exists storage.buckets (id text primary key, name text, public boolean,
  file_size_limit bigint, allowed_mime_types text[]);
create table if not exists storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects add column if not exists metadata jsonb;
alter table storage.objects enable row level security;
create schema if not exists cron;
create or replace function cron.schedule(name text, sched text, cmd text) returns bigint language sql as $$ select 1::bigint $$;
create schema if not exists net;
create table if not exists net.calls (url text, body jsonb, headers jsonb);
create or replace function net.http_post(url text, body jsonb, headers jsonb, timeout_milliseconds int)
  returns bigint language sql as $$ insert into net.calls values (url, body, headers) returning 1::bigint $$;
