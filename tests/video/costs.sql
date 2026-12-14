-- Running costs: admins only, usage totals per month, storage, history
-- backfill runs once, fixed plans validated.
\set ON_ERROR_STOP 1
begin;
insert into public.user_roles (user_id, role) values
  ('00000000-0000-0000-0000-0000000000a1', 'admin'),
  ('00000000-0000-0000-0000-0000000000b1', 'member')
on conflict (user_id) do update set role = excluded.role;

insert into public.video_usage (compute_s, cpu_cores, memory_gib, ai) values
  (3600, 4, 8, '[{"provider":"gemini","model":"gemini-3.5-flash","requests":2,"input_tokens":1000000,"output_tokens":100000}]'),
  (1800, 4, 8, '[{"provider":"gemini","model":"gemini-3.5-flash","requests":1,"input_tokens":500000,"output_tokens":0},
                {"provider":"claude","model":"claude-opus-5-5","requests":1,"input_tokens":2000,"output_tokens":300,"web_searches":4}]');
insert into storage.objects (bucket_id, name, metadata) values
  ('video-derived', 'a/proxy.mp4', '{"size": 1000}'), ('video-derived', 'a/thumb.jpg', '{"size": 24}'),
  ('other-bucket', 'x', '{"size": 99999}');

do $$
begin
  assert (select count(*) from public.video_cost_rates) >= 10, 'prices seeded';

  begin
    insert into public.video_fixed_costs (name, monthly_usd) values ('  ', 10);
    raise exception 'blank name accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.video_fixed_costs (name, monthly_usd) values ('Negative', -1);
    raise exception 'negative cost accepted';
  exception when check_violation then null;
  end;
end $$;

-- A member (non-admin staff) sees nothing and can't call the totals.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
do $$
begin
  assert (select count(*) from public.video_usage) = 0, 'member reads no usage';
  assert (select count(*) from public.video_cost_rates) = 0, 'member reads no prices';
  begin
    perform * from public.video_monthly_usage(12);
    raise exception 'member saw totals';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.video_storage_usage();
    raise exception 'member saw storage';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.video_fixed_costs (name, monthly_usd) values ('Sneaky', 1);
    raise exception 'member added a fixed cost';
  exception when insufficient_privilege then null;
  end;
end $$;

-- An admin can read, edit prices and manage fixed plans, but not write usage.
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a1';
do $$
declare r record;
begin
  assert (select count(*) from public.video_usage) >= 2, 'admin reads usage';
  assert exists (select 1 from public.video_monthly_usage(12)), 'admin sees totals';
  -- totals
  select * into r from public.video_monthly_usage(12) where provider = 'modal' and month = date_trunc('month', now())::date;
  assert r.core_hours >= 6 and r.gib_hours >= 12, 'processing hours summed';
  select * into r from public.video_monthly_usage(12) where provider = 'gemini' and month = date_trunc('month', now())::date;
  assert r.input_tokens >= 1500000 and r.requests >= 3, 'gemini tokens summed';
  select * into r from public.video_monthly_usage(12) where provider = 'claude' and model = 'claude-opus-5-5'
    and month = date_trunc('month', now())::date;
  assert r.web_searches >= 4, 'web searches summed';
  assert (select bytes from public.video_storage_usage() where bucket = 'video-derived') = 1024, 'storage summed';
  assert not exists (select 1 from public.video_storage_usage() where bucket = 'other-bucket'), 'video buckets only';

  update public.video_cost_rates set usd = 2 where key = 'ai:gemini:*:input';
  assert (select usd from public.video_cost_rates where key = 'ai:gemini:*:input') = 2, 'admin edits prices';
  insert into public.video_fixed_costs (name, monthly_usd, note) values ('Supabase Pro', 25, 'database');
  assert (select count(*) from public.video_fixed_costs where name = 'Supabase Pro') = 1, 'admin adds plan';
  begin
    insert into public.video_usage (compute_s) values (1);
    raise exception 'admin wrote usage';
  exception when insufficient_privilege then null;
  end;
end $$;
rollback;
