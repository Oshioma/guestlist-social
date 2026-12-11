-- Style looks: built-in presets got a look, new ones get defaults, and bad
-- values are rejected.
\set ON_ERROR_STOP 1
begin;
do $$ begin
  assert (select grade from public.video_style_presets where name = 'Cinematic & polished') = 'cinematic';
  assert (select transition from public.video_style_presets where name = 'Cinematic & polished') = 'crossfade';
  assert (select grade from public.video_style_presets where name = 'Let AI choose') = 'natural';
  assert (select text_style from public.video_style_presets where name = 'Clean & minimal') = 'outline';
  assert (select bool_and(match_shots) from public.video_style_presets), 'matching on by default';
end $$;

insert into public.video_style_presets (name) values ('Plain');
do $$ begin
  assert (select grade || '/' || transition || '/' || text_style from public.video_style_presets where name = 'Plain')
    = 'natural/cut/bold_box', 'defaults';
end $$;

do $$ begin
  begin
    update public.video_style_presets set grade = 'sepia' where name = 'Plain';
    raise exception 'bad grade accepted';
  exception when check_violation then null;
  end;
  begin
    update public.video_style_presets set transition = 'wipe' where name = 'Plain';
    raise exception 'bad transition accepted';
  exception when check_violation then null;
  end;
  begin
    update public.video_style_presets set transition_s = 3 where name = 'Plain';
    raise exception 'long transition accepted';
  exception when check_violation then null;
  end;
end $$;
rollback;
