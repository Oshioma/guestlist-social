-- Rotation: "Rotate" queues one orient job whose target stacks up while it
-- waits, refuses while a turn is running, and values are checked.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (9, 'Optics');
insert into public.video_projects (id, client_id, name)
values ('eeeeeeee-0000-0000-0000-000000000001', 9, 'Sideways');
insert into public.video_assets (id, client_id, project_id, storage_path, original_filename, size_bytes)
values ('ffffffff-0000-0000-0000-000000000001', 9, 'eeeeeeee-0000-0000-0000-000000000001', '9/e/1.mp4', 'a.mp4', 100);
delete from public.video_jobs where asset_id = 'ffffffff-0000-0000-0000-000000000001';

do $$
declare
  a constant uuid := 'ffffffff-0000-0000-0000-000000000001';
begin
  assert public.video_rotate_asset(a) = 90, 'first press turns 90';
  assert public.video_rotate_asset(a) = 180, 'second press stacks on the queued job';
  assert (select count(*) from public.video_jobs where kind = 'orient' and asset_id = a) = 1, 'one job';
  assert (select payload ->> 'rotation' from public.video_jobs where kind = 'orient' and asset_id = a) = '180';

  update public.video_jobs set status = 'running' where kind = 'orient' and asset_id = a;
  assert public.video_rotate_asset(a) is null, 'busy while a turn is applied';

  -- Worker finished: rotation saved, next press starts from it.
  update public.video_jobs set status = 'done' where kind = 'orient' and asset_id = a;
  update public.video_assets set upright_turn = 180, rotation_source = 'manual' where id = a;
  assert public.video_rotate_asset(a) = 270;
  update public.video_jobs set status = 'done' where kind = 'orient' and asset_id = a;
  update public.video_assets set upright_turn = 270 where id = a;
  assert public.video_rotate_asset(a) = 0, 'wraps round';

  assert public.video_rotate_asset('ffffffff-0000-0000-0000-00000000dead') is null, 'unknown file';
  assert not has_function_privilege('authenticated', 'public.video_rotate_asset(uuid)', 'execute');

  begin
    update public.video_assets set upright_turn = 45 where id = a;
    raise exception 'bad turn accepted';
  exception when check_violation then null;
  end;
  -- The file's own flag (phones) is separate and unconstrained, and doesn't
  -- count as a turn.
  update public.video_assets set rotation = -90 where id = a;
  assert (select upright_turn from public.video_assets where id = a) = 270;
end $$;
rollback;
