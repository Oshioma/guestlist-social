-- Branding: one kit per client with checked values; staff only; projects
-- have branding on by default; the logo bucket is private.
\set ON_ERROR_STOP 1
begin;
insert into public.clients (id, name) values (9, 'Bar');
insert into public.video_projects (id, client_id, name)
values ('eeeeeeee-0000-0000-0000-000000000001', 9, 'Branded');

insert into public.video_brand_kits (client_id, primary_color, end_card, end_card_text)
values (9, '#FFE500', true, '@bar · Book now');

do $$ begin
  assert (select branding from public.video_projects where id = 'eeeeeeee-0000-0000-0000-000000000001'),
    'branding on by default';
  assert (select watermark and font = 'classic' and logo_position = 'top_right' and end_card_s = 2.0
            from public.video_brand_kits where client_id = 9), 'defaults';
  assert (select not public from storage.buckets where id = 'video-brand'), 'logo bucket is private';

  begin
    update public.video_brand_kits set primary_color = 'yellow' where client_id = 9;
    raise exception 'bad colour accepted';
  exception when check_violation then null;
  end;
  begin
    update public.video_brand_kits set font = 'comic' where client_id = 9;
    raise exception 'bad font accepted';
  exception when check_violation then null;
  end;
  begin
    update public.video_brand_kits set logo_scale = 0.9 where client_id = 9;
    raise exception 'huge logo accepted';
  exception when check_violation then null;
  end;
  begin
    update public.video_brand_kits set end_card_s = 12 where client_id = 9;
    raise exception 'long end card accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.video_brand_kits (client_id) values (9);
    raise exception 'second kit for one client accepted';
  exception when unique_violation then null;
  end;
end $$;

-- RLS: only staff see kits.
do $$ begin
  assert (select relrowsecurity from pg_class where oid = 'public.video_brand_kits'::regclass), 'RLS on';
  assert exists (select 1 from pg_policies where tablename = 'video_brand_kits'
                   and policyname = 'video_brand_kits_staff_all'), 'staff policy';
end $$;

-- Client deleted → kit goes too.
delete from public.video_projects where client_id = 9;
delete from public.clients where id = 9;
do $$ begin
  assert not exists (select 1 from public.video_brand_kits where client_id = 9), 'kit removed with the client';
end $$;
rollback;
