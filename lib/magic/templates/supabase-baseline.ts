// The starter database for a Magic website, applied (with the customer's
// approval) right after their Supabase project is created. Every table has
// row-level security with explicit, owner-only policies.
//
// Kept deliberately small: a `profiles` row per signed-up user. Websites add
// their own tables later through approved migrations.

import type { SetupPlan } from "../requirements";

export type BaselineMigration = { name: string; sql: string };

export function baselineMigrations(plan: SetupPlan): BaselineMigration[] {
  if (!plan.features.auth && !plan.features.database) return [];
  const out: BaselineMigration[] = [];
  if (plan.features.auth) {
    out.push({
      name: "magic_profiles",
      sql: `-- One profile per signed-up user. Each person can read and edit only their own.
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text check (char_length(display_name) <= 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

drop policy if exists "profiles: read own" on public.profiles;
create policy "profiles: read own" on public.profiles
  for select to authenticated using ((select auth.uid()) = id);

drop policy if exists "profiles: update own" on public.profiles;
create policy "profiles: update own" on public.profiles
  for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

-- Create the profile automatically when someone signs up.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id) values (new.id) on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
`,
    });
  }
  return out;
}
