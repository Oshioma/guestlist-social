-- Background removal: the per-shot setting, the 'matte' job kind, one cut-out
-- job per shot at a time, service-role-only queueing, and the GPU cost rate.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (31, 'Backdrop');
insert into public.video_projects (id, client_id, name, status)
values ('abababab-0000-0000-0000-000000000001', 31, 'Cut-outs', 'ready');
insert into public.video_assets (id, client_id, project_id, storage_path, original_filename, size_bytes)
values ('abababab-0000-0000-0000-000000000002', 31, 'abababab-0000-0000-0000-000000000001', '31/a/1.mp4', 'a.mp4', 100);
insert into public.video_reels (id, project_id, title, position, status)
values ('abababab-0000-0000-0000-000000000003', 'abababab-0000-0000-0000-000000000001', 'R', 0, 'ready');
insert into public.video_edit_decisions (id, reel_id, position, asset_id, src_start_s, src_end_s)
values ('abababab-0000-0000-0000-000000000004', 'abababab-0000-0000-0000-000000000003', 0,
        'abababab-0000-0000-0000-000000000002', 1, 3);

do $$ begin
  assert (select background from public.video_edit_decisions
           where id = 'abababab-0000-0000-0000-000000000004') = '{}'::jsonb, 'original background by default';
  begin
    update public.video_edit_decisions set background = '[]'::jsonb where id = 'abababab-0000-0000-0000-000000000004';
    assert false, 'non-object background accepted';
  exception when check_violation then null;
  end;
  assert (select usd from public.video_cost_rates where key = 'ai:gpu:*:request') > 0, 'GPU rate present';
end $$;

update public.video_edit_decisions set background = '{"mode": "blur"}'
 where id = 'abababab-0000-0000-0000-000000000004';
select public.video_enqueue_matte('abababab-0000-0000-0000-000000000004');
select public.video_enqueue_matte('abababab-0000-0000-0000-000000000004');
select public.video_enqueue_matte('abababab-0000-0000-0000-0000000000ff'); -- no such shot: nothing
do $$ begin
  assert (select count(*) from public.video_jobs where kind = 'matte') = 1, 'one cut-out at a time per shot';
  assert (select payload->>'decision_id' from public.video_jobs where kind = 'matte')
    = 'abababab-0000-0000-0000-000000000004', 'shot in the payload';
  assert (select reel_id from public.video_jobs where kind = 'matte')
    = 'abababab-0000-0000-0000-000000000003', 'tied to the reel';
end $$;

set local role authenticated;
do $$ begin
  begin
    perform public.video_enqueue_matte('abababab-0000-0000-0000-000000000004');
    assert false, 'signed-in users queued a cut-out directly';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

rollback;
