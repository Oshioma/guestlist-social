-- Upload links: staff give a client (or an event) a private link so anyone
-- holding it can send footage without signing in. Each upload becomes a
-- "single" project in that client, waiting for staff to approve the plan.
-- The uploader gets a private result link (public_token) to watch progress
-- and download the made video.
--
-- Anonymous visitors never touch these tables directly: the upload and
-- result pages go through server code (service role) that checks the token
-- first. RLS here only lets staff manage links.

create table if not exists public.video_upload_links (
  id           uuid primary key default gen_random_uuid(),
  token        text not null unique check (length(token) >= 20),
  client_id    bigint not null references public.clients(id) on delete cascade,
  label        text not null default '' check (length(label) <= 120),
  active       boolean not null default true,
  daily_limit  integer not null default 20 check (daily_limit between 1 and 200),
  created_by   uuid references auth.users(id) on delete set null,
  created_at   timestamptz not null default now()
);

create index if not exists video_upload_links_client_idx on public.video_upload_links (client_id);

alter table public.video_upload_links enable row level security;

drop policy if exists video_upload_links_staff on public.video_upload_links;
create policy video_upload_links_staff on public.video_upload_links
  for all to authenticated
  using (public.video_is_staff())
  with check (public.video_is_staff());

alter table public.video_projects
  add column if not exists upload_link_id uuid references public.video_upload_links(id) on delete set null,
  add column if not exists public_token text,
  -- Files the upload link was allowed to send: [{path, name, size}].
  add column if not exists public_uploads jsonb not null default '[]'::jsonb;

create unique index if not exists video_projects_public_token_idx
  on public.video_projects (public_token) where public_token is not null;
create index if not exists video_projects_upload_link_idx
  on public.video_projects (upload_link_id, created_at) where upload_link_id is not null;
