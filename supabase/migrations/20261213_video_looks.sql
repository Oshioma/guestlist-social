-- ---------------------------------------------------------------------------
-- AI video editor: style presets drive the LOOK of a reel, not just its pace.
--
--   grade         colour grade applied to every shot
--   transition    how shots join: a straight cut, a quick crossfade, or a dip
--                 through black
--   transition_s  length of that crossfade / dip
--   text_style    how on-screen text is drawn
--   match_shots   even out colour and exposure between shots so clips from
--                 different cameras/lighting look like one piece
--
-- A reel can override grade/transition in its settings (`settings.look`),
-- from the reel editor or an AI instruction such as "make it warmer".
-- ---------------------------------------------------------------------------

alter table public.video_style_presets
  add column if not exists grade        text not null default 'natural',
  add column if not exists transition   text not null default 'cut',
  add column if not exists transition_s numeric(3,2) not null default 0.30,
  add column if not exists text_style   text not null default 'bold_box',
  add column if not exists match_shots  boolean not null default true;

alter table public.video_style_presets drop constraint if exists video_style_presets_grade_check;
alter table public.video_style_presets add constraint video_style_presets_grade_check
  check (grade in ('natural', 'warm', 'cool', 'cinematic', 'punchy', 'soft', 'mono'));
alter table public.video_style_presets drop constraint if exists video_style_presets_transition_check;
alter table public.video_style_presets add constraint video_style_presets_transition_check
  check (transition in ('cut', 'crossfade', 'dip'));
alter table public.video_style_presets drop constraint if exists video_style_presets_transition_s_check;
alter table public.video_style_presets add constraint video_style_presets_transition_s_check
  check (transition_s between 0.1 and 1.0);
alter table public.video_style_presets drop constraint if exists video_style_presets_text_style_check;
alter table public.video_style_presets add constraint video_style_presets_text_style_check
  check (text_style in ('bold_box', 'clean', 'outline'));

-- Give the built-in presets a look that fits their description. Only rows
-- still on the defaults are touched, so a look staff already chose is kept.
update public.video_style_presets p
   set grade = v.grade, transition = v.transition, transition_s = v.transition_s, text_style = v.text_style
  from (values
    ('Fast & energetic',       'punchy',    'cut',       0.30, 'bold_box'),
    ('Cinematic & polished',   'cinematic', 'crossfade', 0.40, 'clean'),
    ('Natural & authentic',    'natural',   'cut',       0.30, 'clean'),
    ('Lifestyle storytelling', 'warm',      'crossfade', 0.30, 'clean'),
    ('Clean & minimal',        'soft',      'dip',       0.30, 'outline')
  ) as v(name, grade, transition, transition_s, text_style)
 where p.name = v.name
   and p.grade = 'natural' and p.transition = 'cut' and p.text_style = 'bold_box';
