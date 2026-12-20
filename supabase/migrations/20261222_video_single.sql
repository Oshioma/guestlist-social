-- "Make one video": a quick upload (client, name, footage) that makes a
-- single reel. Stored as an ordinary project so everything else (analysis,
-- planning, the editor, tenant scoping) works unchanged; `kind` only changes
-- how it's shown.
alter table public.video_projects
  add column if not exists kind text not null default 'project';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'video_projects_kind_check') then
    alter table public.video_projects
      add constraint video_projects_kind_check check (kind in ('project', 'single'));
  end if;
end $$;
