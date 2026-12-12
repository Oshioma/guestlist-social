-- ---------------------------------------------------------------------------
-- AI video editor: branding.
--
-- Each client has one brand kit: a logo (watermark in a corner), brand
-- colours (on-screen text boxes, boxed captions, the highlighted word), a
-- brand font, and an optional end card (logo + a line such as the handle or
-- a call to action). Projects use it unless branding is turned off, and a
-- reel can override that in settings.branding. No kit = reels as before.
-- ---------------------------------------------------------------------------

create table if not exists public.video_brand_kits (
  client_id      bigint primary key references public.clients(id) on delete cascade,
  logo_path      text,                                   -- bucket video-brand
  watermark      boolean not null default true,
  logo_position  text not null default 'top_right'
                   check (logo_position in ('top_left', 'top_right', 'bottom_left', 'bottom_right')),
  logo_scale     numeric(3,2) not null default 0.18 check (logo_scale between 0.08 and 0.35),
  logo_opacity   numeric(3,2) not null default 0.85 check (logo_opacity between 0.2 and 1),
  primary_color  text check (primary_color ~ '^#[0-9A-Fa-f]{6}$'),
  accent_color   text check (accent_color ~ '^#[0-9A-Fa-f]{6}$'),
  font           text not null default 'classic'
                   check (font in ('classic', 'poppins', 'anton', 'bebas', 'archivo', 'serif')),
  end_card       boolean not null default false,
  end_card_text  text not null default '' check (length(end_card_text) <= 120),
  end_card_s     numeric(3,1) not null default 2.0 check (end_card_s between 1 and 5),
  end_card_bg    text not null default '#000000' check (end_card_bg ~ '^#[0-9A-Fa-f]{6}$'),
  updated_at     timestamptz not null default now()
);

drop trigger if exists video_brand_kits_touch on public.video_brand_kits;
create trigger video_brand_kits_touch before update on public.video_brand_kits
  for each row execute function public.video_touch_updated_at();

alter table public.video_brand_kits enable row level security;
drop policy if exists video_brand_kits_staff_all on public.video_brand_kits;
create policy video_brand_kits_staff_all on public.video_brand_kits
  for all to authenticated using (public.video_is_staff()) with check (public.video_is_staff());

-- Project-level switch (on by default; does nothing without a kit).
alter table public.video_projects
  add column if not exists branding boolean not null default true;

-- ── Storage: private logo bucket (staff only) ───────────────────────────────

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('video-brand', 'video-brand', false, 10485760, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists video_brand_staff_insert on storage.objects;
create policy video_brand_staff_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'video-brand' and public.video_is_staff());

drop policy if exists video_brand_staff_select on storage.objects;
create policy video_brand_staff_select on storage.objects
  for select to authenticated
  using (bucket_id = 'video-brand' and public.video_is_staff());

drop policy if exists video_brand_staff_delete on storage.objects;
create policy video_brand_staff_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'video-brand' and public.video_is_staff());
