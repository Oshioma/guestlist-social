-- Stuck jobs come back in minutes, not half an hour.
--
-- The worker now refreshes a running job's lock (locked_at) every 20 seconds
-- from a background thread, and hands a job straight back when it's told to
-- stop (a deploy). So a running job whose lock is 3+ minutes old belongs to a
-- worker that died or hung. The every-minute Supabase cron (video-dispatch)
-- now puts those back in the queue itself and wakes a worker for them.

create or replace function public.video_requeue_stale_jobs(p_stale_minutes integer default 3)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
begin
  update public.video_jobs
     set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
         error = coalesce(error, 'The worker stopped before finishing.'),
         message = case when attempts >= max_attempts
                        then 'Processing stopped several times. Try again.'
                        else 'Picked up again after the worker stopped' end,
         run_after = now(), locked_at = null, locked_by = null
   where status = 'running'
     and locked_at < now() - make_interval(mins => greatest(p_stale_minutes, 1));
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke execute on function public.video_requeue_stale_jobs(integer) from public, anon, authenticated;
grant execute on function public.video_requeue_stale_jobs(integer) to service_role;

create or replace function public.video_claim_jobs(
  p_worker text, p_kinds text[], p_limit integer default 1, p_stale_minutes integer default 3
) returns setof public.video_jobs
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.video_requeue_stale_jobs(p_stale_minutes);

  return query
  update public.video_jobs j
     set status = 'running', locked_at = now(), locked_by = p_worker,
         attempts = j.attempts + 1, error = null
   where j.id in (
     select id from public.video_jobs
      where status = 'queued' and run_after <= now() and kind = any (p_kinds)
      order by run_after
      limit greatest(p_limit, 1)
      for update skip locked
   )
  returning j.*;
end;
$$;

revoke execute on function public.video_claim_jobs(text, text[], integer, integer) from public, anon, authenticated;
grant execute on function public.video_claim_jobs(text, text[], integer, integer) to service_role;

create or replace function public.video_dispatch()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  url    text;
  secret text;
begin
  perform public.video_requeue_stale_jobs(3);
  if not exists (
    select 1 from public.video_jobs where status = 'queued' and run_after <= now()
  ) then
    return;
  end if;
  select value into url    from public.cron_runtime_config where key = 'video_worker_url';
  select value into secret from public.cron_runtime_config where key = 'video_worker_secret';
  if url is null or url = '' or secret is null or secret = '' then
    return; -- not configured yet: jobs wait
  end if;
  perform net.http_post(
    url := url,
    body := '{}'::jsonb,
    headers := jsonb_build_object('Authorization', 'Bearer ' || secret,
                                  'Content-Type', 'application/json'),
    timeout_milliseconds := 10000
  );
end;
$$;

revoke execute on function public.video_dispatch() from public, anon, authenticated;
