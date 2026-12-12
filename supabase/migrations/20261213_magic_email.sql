-- Magic Setup — Stage 7b: email sending with Resend.
--
-- Extends magic_email_configurations (created empty in the foundation
-- migration) with what the email service needs to resume safely:
--   * which Resend connection registered the domain, and its region
--   * the exact DNS records Resend asked for (what the Email page shows)
--   * per-step progress (DNS on Vercel, sending key, Vercel setting,
--     Supabase sign-in emails, test email) so a retry only redoes what failed
--   * the id (never the value) of the sending-only API key Magic created
--   * a short lease so two checks never create two keys at once
--
-- One email configuration per website. Tokens and the API key value live in
-- magic_credentials (encrypted), never here.

alter table public.magic_email_configurations
  add column if not exists connection_id   uuid references public.magic_provider_connections(id) on delete set null,
  add column if not exists from_name       text,
  add column if not exists region          text,
  add column if not exists records         jsonb not null default '[]'::jsonb,
  add column if not exists steps           jsonb not null default '{}'::jsonb,
  add column if not exists api_key_id      text,
  add column if not exists domain_status   text,
  add column if not exists last_error      text,
  add column if not exists last_checked_at timestamptz,
  add column if not exists lease_until     timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'magic_email_configurations_from_name_len') then
    alter table public.magic_email_configurations
      add constraint magic_email_configurations_from_name_len check (from_name is null or char_length(from_name) <= 80);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_email_configurations_last_error_len') then
    alter table public.magic_email_configurations
      add constraint magic_email_configurations_last_error_len check (last_error is null or char_length(last_error) <= 500);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_email_configurations_region_chk') then
    alter table public.magic_email_configurations
      add constraint magic_email_configurations_region_chk check (region is null or region in ('us-east-1', 'eu-west-1', 'sa-east-1', 'ap-northeast-1'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_email_configurations_records_array') then
    alter table public.magic_email_configurations
      add constraint magic_email_configurations_records_array check (jsonb_typeof(records) = 'array');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'magic_email_configurations_steps_object') then
    alter table public.magic_email_configurations
      add constraint magic_email_configurations_steps_object check (jsonb_typeof(steps) = 'object');
  end if;
end
$$;

-- One email setup per website (per provider).
create unique index if not exists magic_email_configurations_one_per_project
  on public.magic_email_configurations (project_id, provider);

create index if not exists magic_email_configurations_account_idx
  on public.magic_email_configurations (account_id);

-- The foundation migration already enabled RLS, the member select policy and
-- the updated_at trigger on this table. Writes stay service-role only.
