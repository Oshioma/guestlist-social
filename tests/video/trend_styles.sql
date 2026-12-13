-- Trend styles: starter recipes seeded once, drafts can't be live, weekly
-- research queues one job per week, and only the service role can queue it.
\set ON_ERROR_STOP 1
begin;
do $$
begin
  assert (select count(*) from public.video_style_presets where name = 'POV Discovery') = 1, 'seeded once';
  assert (select recipe -> 'beats' -> 0 ->> 'name' from public.video_style_presets where name = 'POV Discovery')
         = 'POV hook', 'recipe stored';
  assert (select bool_and(status = 'approved') from public.video_style_presets where active), 'live = approved';

  begin
    insert into public.video_style_presets (name, status, active) values ('Draft live', 'draft', true);
    raise exception 'live draft accepted';
  exception when check_violation then null;
  end;
  insert into public.video_style_presets (name, status, active, source) values ('New trend', 'draft', false, 'research');
  begin
    update public.video_style_presets set status = 'pending' where name = 'New trend';
    raise exception 'bad status accepted';
  exception when check_violation then null;
  end;

  delete from public.video_jobs where kind = 'trends';
  perform public.video_enqueue_trend_research();
  perform public.video_enqueue_trend_research();
  assert (select count(*) from public.video_jobs where kind = 'trends') = 1, 'one research job per week';
  assert (select dedupe_key from public.video_jobs where kind = 'trends') = 'trends:' || to_char(now(), 'IYYY-IW');
  assert not has_function_privilege('authenticated', 'public.video_enqueue_trend_research()', 'execute');
end $$;
rollback;
