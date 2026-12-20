-- Make one video: projects default to 'project', 'single' is allowed and
-- anything else is refused.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (12, 'Quick');
insert into public.video_projects (id, client_id, name)
values ('eeeeeeee-0000-0000-0000-000000000c01', 12, 'Full project');
insert into public.video_projects (id, client_id, name, kind, reel_count, approve_plan_first)
values ('eeeeeeee-0000-0000-0000-000000000c02', 12, 'One video', 'single', 1, true);

do $$
begin
  assert (select kind from public.video_projects where id = 'eeeeeeee-0000-0000-0000-000000000c01') = 'project';
  assert (select kind from public.video_projects where id = 'eeeeeeee-0000-0000-0000-000000000c02') = 'single';
  begin
    update public.video_projects set kind = 'batch' where id = 'eeeeeeee-0000-0000-0000-000000000c01';
    assert false, 'unknown kind accepted';
  exception when check_violation then null;
  end;
end $$;
rollback;
