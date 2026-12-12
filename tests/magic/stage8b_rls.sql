-- Magic Setup Stage 8b: backups and DNS snapshots.
--
-- * Members read their own account's backups and DNS snapshots, never another
--   account's, and can't write either.
-- * Snapshot details are bounded.
-- * Pruning drops expired configuration snapshots and old DNS snapshots but
--   keeps each domain's newest pre-move baseline; customers can't call it.

\set ON_ERROR_STOP 1
begin;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a8', 'ann@example.test'),
  ('00000000-0000-0000-0000-0000000000b8', 'ben@example.test');
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000a8', 'Ann Co') as ann_acct \gset
select public.magic_ensure_account('00000000-0000-0000-0000-0000000000b8', 'Ben Co') as ben_acct \gset

insert into public.magic_projects (id, account_id, name, slug, status) values
  ('00000000-0000-0000-0000-00000000a8f0', :'ann_acct', 'Ann site', 'ann-site', 'active'),
  ('00000000-0000-0000-0000-00000000b8f0', :'ben_acct', 'Ben site', 'ben-site', 'active');

insert into public.magic_domains (id, account_id, project_id, hostname, is_apex, is_canonical, workflow) values
  ('00000000-0000-0000-0000-00000000a8d0', :'ann_acct', '00000000-0000-0000-0000-00000000a8f0', 'ann.example', true, true, 'external_dns'),
  ('00000000-0000-0000-0000-00000000b8d0', :'ben_acct', '00000000-0000-0000-0000-00000000b8f0', 'ben.example', true, true, 'vercel_dns');

insert into public.magic_backups (account_id, project_id, provider, kind, status, summary, details, expires_at) values
  (:'ann_acct', '00000000-0000-0000-0000-00000000a8f0', 'magic', 'config_snapshot', 'completed', 'Ann snap', '{"version":1}', now() + interval '10 days'),
  (:'ann_acct', '00000000-0000-0000-0000-00000000a8f0', 'magic', 'config_snapshot', 'completed', 'Ann old', '{"version":1}', now() - interval '1 day'),
  (:'ben_acct', '00000000-0000-0000-0000-00000000b8f0', 'magic', 'config_snapshot', 'completed', 'Ben snap', '{"version":1}', now() + interval '10 days');

insert into public.magic_dns_snapshots (account_id, domain_id, reason, source, records, captured_at) values
  (:'ann_acct', '00000000-0000-0000-0000-00000000a8d0', 'pre_migration', 'public_dns', '[{"type":"MX","name":"","value":"mx.ann.example","priority":10}]', now() - interval '300 days'),
  (:'ann_acct', '00000000-0000-0000-0000-00000000a8d0', 'pre_migration', 'public_dns', '[]', now() - interval '250 days'),
  (:'ann_acct', '00000000-0000-0000-0000-00000000a8d0', 'post_change', 'vercel_api', '[]', now() - interval '200 days'),
  (:'ann_acct', '00000000-0000-0000-0000-00000000a8d0', 'post_change', 'public_dns', '[]', now()),
  (:'ben_acct', '00000000-0000-0000-0000-00000000b8d0', 'pre_change', 'vercel_api', '[]', now());

do $$
begin
  begin
    insert into public.magic_backups (account_id, project_id, provider, kind, details)
    values ((select account_id from public.magic_projects where slug = 'ann-site'), '00000000-0000-0000-0000-00000000a8f0', 'magic', 'config_snapshot',
            jsonb_build_object('blob', repeat('x', 1000001)));
    raise exception 'oversized backup details accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.magic_dns_snapshots (account_id, domain_id, reason, source, records)
    values ((select account_id from public.magic_projects where slug = 'ann-site'), '00000000-0000-0000-0000-00000000a8d0', 'pre_change', 'vercel_api', '{"not":"an array"}');
    raise exception 'non-array snapshot accepted';
  exception when check_violation then null;
  end;
end $$;

-- ── As Ann ─────────────────────────────────────────────────────────────────
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a8', true);

do $$
begin
  if (select count(*) from public.magic_backups) <> 2 then raise exception 'Ann should see exactly her two backups'; end if;
  if exists (select 1 from public.magic_backups where summary = 'Ben snap') then raise exception 'Ann can see Ben''s backups'; end if;
  if (select count(*) from public.magic_dns_snapshots) <> 4 then raise exception 'Ann should see exactly her four DNS snapshots'; end if;
  begin
    insert into public.magic_backups (account_id, project_id, provider, kind)
    values ((select account_id from public.magic_projects where slug = 'ann-site'), '00000000-0000-0000-0000-00000000a8f0', 'magic', 'config_snapshot');
    raise exception 'authenticated could write a backup';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
  begin
    insert into public.magic_dns_snapshots (account_id, domain_id, reason, source)
    values ((select account_id from public.magic_projects where slug = 'ann-site'), '00000000-0000-0000-0000-00000000a8d0', 'pre_change', 'public_dns');
    raise exception 'authenticated could write a DNS snapshot';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
  update public.magic_backups set summary = 'tampered';
  delete from public.magic_dns_snapshots;
  begin
    perform public.magic_prune_snapshots();
    raise exception 'authenticated could run the pruning job';
  exception when insufficient_privilege or others then
    if sqlerrm like 'authenticated could%' then raise; end if;
  end;
end $$;

reset role;

do $$
begin
  if exists (select 1 from public.magic_backups where summary = 'tampered') then raise exception 'a customer edited a backup'; end if;
  if (select count(*) from public.magic_dns_snapshots) <> 5 then raise exception 'a customer deleted DNS snapshots'; end if;
end $$;

select public.magic_prune_snapshots();

do $$
begin
  if exists (select 1 from public.magic_backups where summary = 'Ann old') then raise exception 'expired snapshot not pruned'; end if;
  if (select count(*) from public.magic_backups) <> 2 then raise exception 'live snapshots were pruned'; end if;
  -- Ann: the 250-day pre_migration baseline stays (newest pre-move), the 300-day one and the 200-day post_change go.
  if (select count(*) from public.magic_dns_snapshots where domain_id = '00000000-0000-0000-0000-00000000a8d0') <> 2 then raise exception 'DNS pruning kept or dropped the wrong snapshots'; end if;
  if not exists (select 1 from public.magic_dns_snapshots where reason = 'pre_migration' and captured_at < now() - interval '200 days') then raise exception 'the pre-move baseline was pruned'; end if;
  if (select count(*) from public.magic_dns_snapshots where domain_id = '00000000-0000-0000-0000-00000000b8d0') <> 1 then raise exception 'Ben''s snapshot was pruned'; end if;
end $$;

select 'stage8b_rls: ok' as result;
