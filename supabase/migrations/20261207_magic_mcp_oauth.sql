-- ---------------------------------------------------------------------------
-- Magic Setup — Stage 2: OAuth authorization server for the remote MCP
-- connector (/api/magic/mcp).
--
-- Claude (or any MCP client) registers itself (RFC 7591 dynamic client
-- registration), sends the user to Magic's consent page, and exchanges the
-- returned code (PKCE S256) for an access token + rotating refresh token.
--
--   magic_mcp_clients      registered OAuth clients. SERVICE ROLE ONLY.
--   magic_mcp_grants       one approval: (client, user, account, scope).
--                          The user can see and revoke their own grants
--                          ("Connected apps"); revoking kills every token.
--   magic_mcp_auth_codes   single-use authorization codes (hash only).
--                          SERVICE ROLE ONLY.
--   magic_mcp_tokens       access + refresh tokens (SHA-256 hash only, the
--                          raw token is never stored). SERVICE ROLE ONLY.
--
-- Tokens and codes are opaque random strings; the database only ever holds
-- their SHA-256 hash, so a database leak does not leak usable tokens.
--
-- Idempotent: safe to replay. Depends on 20261206_magic_foundation.sql.
-- ---------------------------------------------------------------------------

begin;

create table if not exists public.magic_mcp_clients (
  client_id                   text primary key,
  client_name                 text not null default 'MCP client',
  redirect_uris               text[] not null,
  grant_types                 text[] not null default array['authorization_code', 'refresh_token'],
  token_endpoint_auth_method  text not null default 'none' check (token_endpoint_auth_method in
                                ('none', 'client_secret_post', 'client_secret_basic')),
  client_secret_hash          text,
  client_uri                  text,
  software_id                 text,
  software_version            text,
  created_at                  timestamptz not null default now(),
  last_used_at                timestamptz,
  constraint magic_mcp_clients_secret_ck check (
    (token_endpoint_auth_method = 'none') = (client_secret_hash is null)
  )
);

create table if not exists public.magic_mcp_grants (
  id            uuid primary key default gen_random_uuid(),
  client_id     text not null references public.magic_mcp_clients(client_id) on delete cascade,
  -- Denormalised so "Connected apps" can render without reading the clients
  -- table (which stays service-role only).
  client_name   text not null,
  redirect_host text not null,
  user_id       uuid not null references auth.users(id) on delete cascade,
  account_id    uuid not null references public.magic_accounts(id) on delete cascade,
  scope         text not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
create index if not exists magic_mcp_grants_user_idx on public.magic_mcp_grants (user_id, account_id) where revoked_at is null;
create index if not exists magic_mcp_grants_client_idx on public.magic_mcp_grants (client_id);

create table if not exists public.magic_mcp_auth_codes (
  code_hash       text primary key,
  grant_id        uuid not null references public.magic_mcp_grants(id) on delete cascade,
  client_id       text not null references public.magic_mcp_clients(client_id) on delete cascade,
  redirect_uri    text not null,
  code_challenge  text not null,
  scope           text not null,
  resource        text not null,
  -- Tokens issued from this code share this family, so a replayed code can
  -- revoke them (RFC 6749 §4.1.2).
  family_id       uuid not null default gen_random_uuid(),
  expires_at      timestamptz not null,
  used_at         timestamptz,
  created_at      timestamptz not null default now()
);
create index if not exists magic_mcp_auth_codes_expiry_idx on public.magic_mcp_auth_codes (expires_at);

create table if not exists public.magic_mcp_tokens (
  token_hash    text primary key,
  kind          text not null check (kind in ('access', 'refresh')),
  grant_id      uuid not null references public.magic_mcp_grants(id) on delete cascade,
  client_id     text not null references public.magic_mcp_clients(client_id) on delete cascade,
  family_id     uuid not null,
  scope         text not null,
  resource      text not null,
  expires_at    timestamptz not null,
  -- Refresh tokens rotate: used_at is set atomically on first use; a second
  -- use is a replay and revokes the whole family.
  used_at       timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now()
);
create index if not exists magic_mcp_tokens_family_idx on public.magic_mcp_tokens (family_id);
create index if not exists magic_mcp_tokens_grant_idx on public.magic_mcp_tokens (grant_id);
create index if not exists magic_mcp_tokens_expiry_idx on public.magic_mcp_tokens (expires_at);

drop trigger if exists magic_mcp_grants_touch on public.magic_mcp_grants;
create trigger magic_mcp_grants_touch before update on public.magic_mcp_grants
  for each row execute function public.magic_touch_updated_at();

-- ── RLS ─────────────────────────────────────────────────────────────────────
alter table public.magic_mcp_clients    enable row level security;
alter table public.magic_mcp_grants     enable row level security;
alter table public.magic_mcp_auth_codes enable row level security;
alter table public.magic_mcp_tokens     enable row level security;

-- A user sees only their own grants, in accounts they still belong to.
-- No insert/update/delete policies: revocation goes through a server action
-- that verifies the user and account first.
drop policy if exists magic_mcp_grants_own_select on public.magic_mcp_grants;
create policy magic_mcp_grants_own_select on public.magic_mcp_grants
  for select to authenticated
  using (user_id = auth.uid() and account_id in (select public.magic_account_ids()));

revoke all on public.magic_mcp_clients, public.magic_mcp_auth_codes, public.magic_mcp_tokens
  from anon, authenticated;
revoke insert, update, delete on public.magic_mcp_grants from anon, authenticated;

-- ── Retention ───────────────────────────────────────────────────────────────
create or replace function public.magic_mcp_purge_expired()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.magic_mcp_auth_codes where expires_at < now() - interval '1 day';
  delete from public.magic_mcp_tokens
   where expires_at < now() - interval '1 day'
      or (revoked_at is not null and revoked_at < now() - interval '7 days');
  -- Revoked grants are kept 90 days for the activity trail, then removed.
  delete from public.magic_mcp_grants where revoked_at < now() - interval '90 days';
  -- Clients that registered but never completed a grant, after 30 days.
  delete from public.magic_mcp_clients c
   where c.created_at < now() - interval '30 days'
     and not exists (select 1 from public.magic_mcp_grants g where g.client_id = c.client_id);
end
$$;

revoke all on function public.magic_mcp_purge_expired() from public, anon, authenticated;

commit;

-- Supabase-side schedule (pg_cron), outside the transaction so a missing
-- extension can't roll back the schema above.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('magic-mcp-purge-expired', '41 3 * * *', 'select public.magic_mcp_purge_expired()');
  end if;
end
$$;
