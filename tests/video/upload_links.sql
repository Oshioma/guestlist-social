-- Upload links: staff-only RLS (signed-out visitors and non-staff see and
-- write nothing), token rules, and one result token per upload.
\set ON_ERROR_STOP 1
begin;
insert into auth.users (id) values
  ('00000000-0000-0000-0000-0000000000c1'), ('00000000-0000-0000-0000-0000000000c2');
insert into public.user_roles values ('00000000-0000-0000-0000-0000000000c1', 'admin');
insert into public.clients (id, name) values (21, 'Linked');
insert into public.video_upload_links (id, token, client_id, label)
values ('eeeeeeee-0000-0000-0000-000000000d01', 'abcdefghijklmnopqrstuv', 21, 'NYE');
insert into public.video_projects (id, client_id, name, kind, upload_link_id, public_token)
values ('eeeeeeee-0000-0000-0000-000000000d02', 21, 'Sent', 'single',
        'eeeeeeee-0000-0000-0000-000000000d01', 'resulttoken-resulttoken-1');

do $$
begin
  begin
    insert into public.video_upload_links (token, client_id) values ('short', 21);
    assert false, 'short token accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.video_projects (client_id, name, public_token) values (21, 'Dup', 'resulttoken-resulttoken-1');
    assert false, 'duplicate result token accepted';
  exception when unique_violation then null;
  end;
end $$;

set local role anon;
do $$
begin
  assert (select count(*) from public.video_upload_links) = 0, 'signed-out visitors see no links';
  begin
    insert into public.video_upload_links (token, client_id) values ('anonanonanonanonanonan', 21);
    assert false, 'signed-out visitor created a link';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000c2';
do $$
begin
  assert (select count(*) from public.video_upload_links) = 0, 'non-staff sees no links';
  begin
    insert into public.video_upload_links (token, client_id) values ('zzzzzzzzzzzzzzzzzzzzzz', 21);
    assert false, 'non-staff created a link';
  exception when insufficient_privilege then null;
  end;
end $$;

set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000c1';
do $$
begin
  assert (select count(*) from public.video_upload_links) = 1, 'staff sees links';
  update public.video_upload_links set active = false where id = 'eeeeeeee-0000-0000-0000-000000000d01';
  assert not (select active from public.video_upload_links where id = 'eeeeeeee-0000-0000-0000-000000000d01');
end $$;
rollback;
