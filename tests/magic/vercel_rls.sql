-- Magic Setup Stage 4 — Vercel installations and deployments.
--
-- * One Vercel installation (icfg_…) can be bound to only one Magic account.
-- * Deployments: members read only their own account's rows, can't write.
-- * Purge removes old Vercel webhook ids only; browsers can't call it.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a4', 'gina@example.test'),
  ('00000000-0000-0000-0000-0000000000b4', 'hal@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000a4', 'Gina Co') as gina_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000b4', 'Hal Co') as hal_acct \gset

insert into public.magic_provider_connections (id, account_id, provider, status, external_account_id, external_account_name, metadata)
values ('00000000-0000-0000-0000-00000000a4c0', :'gina_acct', 'vercel', 'connected', 'icfg_gina', 'Gina', '{"team_id": null}');

-- The same installation can't be bound to Hal's account while Gina's is live…
do $$
begin
  begin
    insert into public.magic_provider_connections (account_id, provider, status, external_account_id)
    values ((select id from public.magic_accounts where name = 'Hal Co'), 'vercel', 'connected', 'icfg_gina');
    raise exception 'one Vercel installation bound to two Magic accounts';
  exception when unique_violation then null;
  end;
end $$;
-- …but after Gina's is revoked, it can be connected again.
update public.magic_provider_connections set status = 'revoked' where id = '00000000-0000-0000-0000-00000000a4c0';
insert into public.magic_provider_connections (account_id, provider, status, external_account_id)
values (:'hal_acct', 'vercel', 'connected', 'icfg_gina');

insert into public.magic_projects (id, account_id, name, slug) values
  ('00000000-0000-0000-0000-00000000a4f0', :'gina_acct', 'Gina site', 'gina-site'),
  ('00000000-0000-0000-0000-00000000b4f0', :'hal_acct', 'Hal site', 'hal-site');
insert into public.magic_deployments (account_id, project_id, provider_deployment_id, state, target, error_message, inspector_url) values
  (:'gina_acct', '00000000-0000-0000-0000-00000000a4f0', 'dpl_gina1', 'ready', 'production', null, 'https://vercel.com/x'),
  (:'hal_acct', '00000000-0000-0000-0000-00000000b4f0', 'dpl_hal1', 'error', 'production', 'Build failed', null);

insert into public.magic_webhook_events (provider, event_id, received_at) values
  ('vercel', 'v-old', now() - interval '40 days'),
  ('vercel', 'v-new', now()),
  ('github', 'g-old-keep', now() - interval '40 days');
select public.magic_vercel_purge_expired();
do $$
begin
  if exists (select 1 from public.magic_webhook_events where event_id = 'v-old') then raise exception 'old vercel id not purged'; end if;
  if not exists (select 1 from public.magic_webhook_events where event_id = 'v-new') then raise exception 'recent vercel id purged'; end if;
  if not exists (select 1 from public.magic_webhook_events where event_id = 'g-old-keep') then raise exception 'vercel purge touched another provider'; end if;
end $$;

-- ── As Gina ────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a4', true);

do $$
begin
  if (select count(*) from public.magic_deployments) <> 1 then
    raise exception 'Gina should see exactly 1 deployment, saw %', (select count(*) from public.magic_deployments);
  end if;
  if exists (select 1 from public.magic_deployments where provider_deployment_id = 'dpl_hal1') then
    raise exception 'Gina can see Hal''s deployment';
  end if;
  begin
    update public.magic_deployments set state = 'error';
    if exists (select 1 from public.magic_deployments where state = 'error') then
      raise exception 'authenticated could update deployments';
    end if;
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.magic_vercel_purge_expired();
    raise exception 'authenticated can call the vercel purge';
  exception when insufficient_privilege then null;
  end;
end $$;

reset role;
select 'vercel_rls: ok' as result;
rollback;
