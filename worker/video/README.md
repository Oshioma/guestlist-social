# Video worker (Modal)

Python worker for the AI video editor at `/video`. It runs FFmpeg (and, in
later phases, scene detection, OpenCV quality analysis and Gemini/Claude
calls) on [Modal](https://modal.com), because Vercel can't process large video.

## How work flows

1. The browser uploads the original straight to Supabase Storage
   (`video-originals`, private, resumable).
2. Inserting the `video_assets` row queues an `ingest` job (DB trigger).
3. **Supabase cron** (`video-dispatch`, every minute) calls this worker's
   `dispatch` URL when jobs are waiting. The app also pokes it straight away.
4. `run_jobs` claims jobs atomically (`video_claim_jobs`, SKIP LOCKED), so
   no job runs twice, and a crashed runner's job is reclaimed after 30 minutes.
5. Failures: bad files fail at once with a plain-English reason, and other
   errors retry up to 3 times with backoff.

| Job | What it does |
|---|---|
| `ingest` | ffprobe metadata (duration, resolution, fps, codecs, rotation, HDR), validation, a thumbnail, and a 720p H.264 preview (HDR tone-mapped, upright). Originals are only read. |
| `purge_original` | Deletes an original after its 90-day retention, unless someone pressed "Keep 90 more days". |

## One-time setup

```bash
pip install modal fastapi
modal setup
modal secret create guestlist-video \
  SUPABASE_URL=https://<project>.supabase.co \
  SUPABASE_SERVICE_ROLE_KEY=<service role key> \
  VIDEO_WORKER_SECRET=<long random string>
cd worker/video && modal deploy modal_app.py
```

Then, in the Supabase SQL editor (use the `dispatch` URL `modal deploy` prints):

```sql
update public.cron_runtime_config set value = 'https://<workspace>--guestlist-video-dispatch.modal.run'
 where key = 'video_worker_url';
update public.cron_runtime_config set value = '<same VIDEO_WORKER_SECRET>'
 where key = 'video_worker_secret';
```

In Vercel, set `VIDEO_WORKER_DISPATCH_URL` and `VIDEO_WORKER_SECRET` to the
same values; these give instant start-up instead of waiting up to a minute.

In Supabase → Storage → Settings, raise the **global upload limit to at least
10 GB**. Bucket limits can't exceed it.

## Tests

```bash
cd worker/video && pip install -r requirements.txt && python -m pytest -q
```

The tests generate real clips with FFmpeg (H.264, rotated iPhone-style HEVC
MOV, VP9 WebM, HDR, corrupt, audio-only) and check probing, proxies,
thumbnails and the job runner's retry and failure handling.
