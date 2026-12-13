-- ---------------------------------------------------------------------------
-- AI video editor: trending styles that write the whole reel.
--
-- A style preset now carries a `recipe` (see worker gl_video/styles.py):
-- story beats, hook formula, on-screen text rule, caption style, font, music
-- mood and post-caption tone. Picking a style makes the planner write the
-- hook, the line on each beat and the post caption, and the render use the
-- style's captions and font.
--
-- Trend research: every week a `trends` job has Claude search the web for
-- formats that are working now and adds them as DRAFT styles (status
-- 'draft', not active). Staff approve them in the Styles library; only
-- approved, active styles can be picked.
-- ---------------------------------------------------------------------------

alter table public.video_style_presets
  add column if not exists recipe        jsonb not null default '{}'::jsonb,
  add column if not exists status        text  not null default 'approved',
  add column if not exists source        text  not null default 'curated',
  add column if not exists researched_at date;

alter table public.video_style_presets drop constraint if exists video_style_presets_status_check;
alter table public.video_style_presets add constraint video_style_presets_status_check
  check (status in ('draft', 'approved', 'rejected'));
alter table public.video_style_presets drop constraint if exists video_style_presets_source_check;
alter table public.video_style_presets add constraint video_style_presets_source_check
  check (source in ('curated', 'research'));
-- Only approved styles can be live.
alter table public.video_style_presets drop constraint if exists video_style_presets_active_approved_check;
alter table public.video_style_presets add constraint video_style_presets_active_approved_check
  check (not active or status = 'approved');

alter table public.video_jobs drop constraint if exists video_jobs_kind_check;
alter table public.video_jobs add constraint video_jobs_kind_check
  check (kind in ('ingest', 'analyse', 'match', 'plan', 'edit', 'render', 'export', 'purge_original', 'music',
                  'transcribe', 'orient', 'trends'));

-- One research run per ISO week (and none while one is waiting/running).
create or replace function public.video_enqueue_trend_research()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.video_enqueue_job('trends', 'trends:' || to_char(now(), 'IYYY-IW'), null, null);
  perform public.video_dispatch();
end;
$$;

revoke execute on function public.video_enqueue_trend_research() from public, anon, authenticated;
grant execute on function public.video_enqueue_trend_research() to service_role;

do $$
begin
  perform cron.schedule('video-trend-research', '17 6 * * 1', 'select public.video_enqueue_trend_research()');
exception when others then
  raise notice 'pg_cron scheduling skipped: %', sqlerrm;
end $$;

-- "Use this style for this reel": an edit job that rebuilds the reel to the
-- style's recipe (worker: produce.handle_edit with payload.style_id).
create or replace function public.video_enqueue_restyle(p_reel uuid, p_style uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
begin
  select id, project_id into r from public.video_reels where id = p_reel;
  if r.id is null or not exists (select 1 from public.video_style_presets
                                   where id = p_style and active and status = 'approved') then
    return;
  end if;
  perform public.video_enqueue_job('edit', 'edit:' || r.id::text, r.project_id, null, r.id,
                                   jsonb_build_object('style_id', p_style));
end;
$$;

revoke execute on function public.video_enqueue_restyle(uuid, uuid) from public, anon, authenticated;
grant execute on function public.video_enqueue_restyle(uuid, uuid) to service_role;

-- Starter library: proven short-form formats any local business can film.
insert into public.video_style_presets
  (name, description, pace, avg_shot_s, grade, transition, transition_s, text_style, is_trend, active,
   status, source, sort_order, recipe)
select v.name, v.description, v.pace, v.avg_shot_s, v.grade, v.transition, 0.3, v.text_style, true, true,
       'approved', 'curated', v.sort_order, v.recipe::jsonb
  from (values
  ('POV Discovery', 'First-person "POV: you just found…" reveal of the place, product or service.',
   'fast', 1.6, 'warm', 'cut', 'bold_box', 10,
   '{"beats":[{"name":"POV hook","goal":"Open on the most striking moment with a POV line that puts the viewer in the scene"},{"name":"First look","goal":"What they see first: the space, the product, the welcome"},{"name":"The details","goal":"Close-ups that reward attention"},{"name":"The moment","goal":"The best part: the try-on, the first bite, the result"},{"name":"Invite","goal":"Make it easy to come and do the same"}],"hook_formula":"POV: you just found [the place/product] everyone will ask you about","text_mode":"story","caption_style":"bold","font":"poppins","music_mood":"upbeat, warm, curious","post_caption":{"tone":"friendly, second person, a little excited","hashtags":5},"why_trending":"First-person framing keeps viewers watching to see what they get; a staple of discovery-style Reels and TikToks."}'),
  ('Three Reasons Why', 'A quick numbered list: three reasons to choose this place or product.',
   'fast', 1.8, 'punchy', 'cut', 'bold_box', 11,
   '{"beats":[{"name":"Promise","goal":"Hook that promises three reasons, over the strongest shot"},{"name":"Reason 1","goal":"First reason, shown not told"},{"name":"Reason 2","goal":"Second reason, a different angle"},{"name":"Reason 3","goal":"The best reason, saved for last"},{"name":"Call to action","goal":"Tell them what to do next"}],"hook_formula":"3 reasons [audience] keep coming back to [business]","text_mode":"story","caption_style":"bold","font":"anton","music_mood":"punchy, confident","post_caption":{"tone":"clear and confident, restates the three reasons in short","hashtags":5},"why_trending":"Numbered lists set a clear payoff, so people stay to the end and save the post."}'),
  ('Before And After', 'A transformation: the starting point, the work, the result.',
   'medium', 2.2, 'punchy', 'crossfade', 'clean', 12,
   '{"beats":[{"name":"Tease the result","goal":"Flash the finished result for a second to hook"},{"name":"Before","goal":"Where it started"},{"name":"The work","goal":"The skill and care that go into it"},{"name":"After","goal":"The full reveal, held a little longer"},{"name":"Invite","goal":"Book or visit to get the same"}],"hook_formula":"Wait for the after… [what changes]","text_mode":"story","caption_style":"minimal","font":"bebas","music_mood":"building, satisfying reveal","post_caption":{"tone":"proud, shows the craft","hashtags":5},"why_trending":"Transformations deliver a guaranteed payoff, which drives watch time and shares."}'),
  ('Behind The Craft', 'Satisfying, close-up process shots of how it is made or done, with few words.',
   'medium', 2.4, 'cinematic', 'crossfade', 'clean', 13,
   '{"beats":[{"name":"Intrigue","goal":"An unusual close-up that makes you wonder what it is"},{"name":"Process","goal":"Hands at work, step by step"},{"name":"Detail","goal":"The tiny details that show expertise"},{"name":"Finished","goal":"The finished piece in its best light"}],"hook_formula":"How [product/service] is actually made","text_mode":"hook_cta","caption_style":null,"font":"serif","music_mood":"calm, textured, satisfying","post_caption":{"tone":"warm, proud of the craft, a little behind-the-scenes","hashtags":4},"why_trending":"Process and craft footage is calming and rewatchable; audiences favour authentic behind-the-scenes over polished ads."}'),
  ('Day In The Life', 'A day at the business, told through the team, from opening to the best moment.',
   'medium', 2.0, 'natural', 'cut', 'clean', 14,
   '{"beats":[{"name":"Morning","goal":"Opening up: doors, lights, first coffee"},{"name":"The team","goal":"Faces and personality"},{"name":"The work","goal":"What a normal day looks like"},{"name":"Best bit","goal":"The highlight of the day"},{"name":"Sign off","goal":"Closing moment and an invitation"}],"hook_formula":"A day in the life at [business]","text_mode":"story","caption_style":"karaoke","font":"poppins","music_mood":"easy, feel-good","post_caption":{"tone":"personal, from the team, relaxed","hashtags":5},"why_trending":"People-first, unpolished day-in-the-life content builds trust and performs well for local businesses."}'),
  ('Myth Vs Fact', 'Bust a common myth about the product or service, then show the truth.',
   'medium', 2.2, 'natural', 'cut', 'bold_box', 15,
   '{"beats":[{"name":"Myth","goal":"State the common myth over a striking shot"},{"name":"Fact","goal":"The truth, shown with the expert or the product"},{"name":"Proof","goal":"A detail that backs it up"},{"name":"Takeaway","goal":"What to do instead, and where"}],"hook_formula":"Myth: [common belief]. Here is the truth.","text_mode":"story","caption_style":"boxed","font":"archivo","music_mood":"light, curious","post_caption":{"tone":"helpful expert, plain language","hashtags":4},"why_trending":"Short educational content positions the business as the expert and gets saved and shared."}')
  ) as v(name, description, pace, avg_shot_s, grade, transition, text_style, sort_order, recipe)
 where not exists (select 1 from public.video_style_presets p where lower(p.name) = lower(v.name));
