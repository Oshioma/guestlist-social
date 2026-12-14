# Video worker (Modal)

Python worker for the AI video editor at `/video`. It runs FFmpeg, shot
detection, OpenCV quality analysis, and the Gemini (vision) and Claude (brief
matching) calls on [Modal](https://modal.com), because Vercel can't process
large video.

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
| `analyse` | Queued when `ingest` finishes. On the 720p preview: shot cuts (PySceneDetect), camera motion (tile phase correlation), shake vs. smooth pans vs. "camera moving between shots", sharpness, exposure and audio. Splits each shot into 1–6 s moments, then grabs 3 frames per usable moment and asks Gemini what is visible. Gemini never sees the brief, so it can't "find" what the client hoped for. Unsure moments get a second look as a short clip. |
| `match` | Queued once every file in the project is analysed (and again whenever the brief changes). Claude turns the brief into must-haves and things to avoid, then scores every moment for relevance and brand fit. Must-haves with no usable footage are reported as **missing**, not faked. Scores are saved only if the brief hasn't changed since the job started. |
| `plan` | Queued automatically after the first `match` (and whenever someone presses "Make my reels" or "Re-plan"). Claude groups the best moments into distinct reels, each with its own purpose, and picks the shot order, an opening line and the CTA. The worker then enforces the rules: only real usable footage, no reuse across reels unless allowed, shots trimmed inside their moments and fitted to the target length, and no padding. If the footage can't support the requested number of reels, it plans fewer and says why. A re-match after a brief edit never replaces an existing plan. |
| `edit` | From "Tell the AI what to change" in the reel editor. Claude (`VIDEO_CLAUDE_PLAN_EFFORT`) gets the reel's current shots and the other usable moments, and returns a new shot list. The code then enforces the rules: locked shots are kept exactly and stay in place, unknown or repeated moments are dropped, shots are trimmed inside their moment, and the reel can't be emptied. The decisions are saved, the reel's version goes up, and a `render` is queued. If someone edits the reel by hand while the AI is working, the AI's version is discarded rather than overwriting theirs. |
| `render` | One per reel, queued straight after planning (or on "Approve plan & make" when approval is on) and on "Make again". Each shot is cut from the **original** (or the 720p preview once the original has been deleted after 90 days), HDR tone-mapped, then fixed where flagged (stabilise with vid.stab, brighten, sharpen). It's reframed to 9:16, 1:1 or 16:9 around the subject, using faces when the YuNet model is in the image and saliency + motion otherwise, with an eased pan when the subject moves. Optional opening/closing text is added, audio fades at each cut, the client's end card is added, and the result is joined; a final pass adds the logo watermark and captions and levels the sound to -14 LUFS. The auto framing is saved on each shot so it can be adjusted later. Each request carries the reel's version, so a stale render is discarded. |
| `export` | When the last reel finishes: a ZIP of every made reel plus `footage-usage.csv` (which source seconds each reel used) and `project-report.json`. |
| `purge_original` | Deletes an original after its 90-day retention, unless someone pressed "Keep 90 more days". |
| `music` | When a track is added to the Music library (or retried). Reads its length, tempo and beat times (numpy: spectral-flux onsets, autocorrelation tempo, dynamic-programming beat tracker) and where the music gets going after a quiet intro. A track with no steady beat can still be used, just not cut to the beat. |
| `transcribe` | After analysis, for each file with sound. faster-whisper (`VIDEO_WHISPER_MODEL`, default `small`, baked into the image) writes the speech with word timings onto the file (`video_assets.transcript`). If a reel with captions is made before this has run, the render transcribes the file itself, once. |
| `trends` | Weekly (Monday 06:17 UTC) or "Find new trends now". Claude researches trending short-form formats with web search and adds up to 5 draft styles for staff to review. |
| `orient` | Someone pressed **Rotate** on a file (payload `rotation`), or the file was analysed before orientation was checked (no payload: detect). Saves the rotation, turns the thumbnails, resets automatic framing and re-makes reels that use the file. |

### Trending styles

A style is a whole recipe, not just a look: story beats, a hook formula, an
on-screen text rule (none / hook + call to action / a line per beat), a
caption style, a font, a music mood and a post-caption tone
(`video_style_presets.recipe`, normalised in `gl_video/styles.py`). With a
recipe style the planner writes each reel's hook, the line on each beat and
the post caption with hashtags; the render shows the lines and uses the
style's captions and font (a client's brand-kit font still wins). A reel can
take its own style ("Style" in the reel editor): an `edit` job with
`payload.style_id` rebuilds it in that style. Changing the project's style
re-plans its reels.

Every Monday (pg_cron `video-trend-research`, or **Find new trends now** on
the Styles page) a `trends` job has Claude search the web for formats working
now (`gl_video/trends.py`: web search for notes, then a JSON call to turn them
into recipes). New styles arrive as drafts; staff approve them before anyone
can pick them. A starter library of proven formats is seeded by the migration.

### Which way is up

Cameras such as Canon and Sony write no rotation flag when held vertically, so
the file is landscape and the picture is sideways (phones do write one, and
it's honoured on ingest). Analysis checks a few frames: faces settle it when
there are any (YuNet only finds upright faces, so all four turns are tried);
otherwise Gemini says which edge is the real top and a clear majority wins.
When unsure it leaves the file alone. The result (`video_assets.rotation`,
degrees clockwise) is used for descriptions, thumbnails, framing and the
render. **Rotate** on a footage card overrides it (`orient` job: thumbnails
turned, auto framing reset, reels using the file re-made). Files analysed
before this existed are checked once by the migration's backfill.

### Branding

Each client has one brand kit (client page → Brand kit): a logo, two colours, a font and an optional end card. Projects use it unless the Branding card is switched off, and a reel can override that in the editor. Without a kit, reels look as before.

- **Logo watermark** in a chosen corner at 8–35% of the width and 20–100% opacity, kept clear of the platform's top bar and, on vertical video, of the buttons and caption area. It's left off the end card.
- **Brand colour** fills the box behind on-screen text and boxed captions (text turns black or white, whichever reads better). **Highlight colour** marks the word being said in word-by-word captions.
- **Font** for on-screen text, captions and the end card: DejaVu Sans Bold, Poppins Bold, Anton, Bebas Neue, Archivo Black or DM Serif Display (open-licence Google Fonts, baked into the image under `VIDEO_FONTS_DIR`). If a font file is missing the render falls back to DejaVu Sans rather than failing.
- **End card**: 1–5 s on the brand background with the logo in the middle and a line such as the handle or "Book now". It joins with the reel's transition, and the music carries on under it.

Logos are in the private `video-brand` bucket (PNG, JPG or WebP, up to 10 MB). A saved kit applies to reels made from then on; turning branding on or off re-makes the affected reels. What was used is saved on the reel (`settings.branding_used`).

### Captions

On per project (Captions card) or per reel. Only shots that keep their own sound are captioned: their words are placed on the reel's clock (accounting for crossfades), grouped into short lines (up to ~18 characters or 4 words on vertical video, breaking at punctuation, pauses and cuts) and burned in with libass in one of four styles: Bold, Word by word (the word being said is highlighted), Boxed or Minimal. Each made reel also gets an `.srt` for platforms' own captions, included in the export ZIP. Corrections made in the editor are saved on the footage file's transcript, so they survive trims and fix the same words in every reel.

### Music

A project picks a track from the house library or the client's own tracks; a reel can choose another or none. With **cut to the beat** on, each cut moves to the nearest beat it can reach: a shot changes by at most 35%, never drops below 0.6 s, never runs past the footage, and locked shots keep their exact length. The music starts where it gets going, loops if the reel is longer, fades in and out, and dips under the footage's own sound (sidechain compression) before everything is levelled to -14 LUFS. The track and its licence note go into `project-report.json` in the export.

### Look (style presets)

The project's style sets the colour grade (natural, warm, cool, cinematic, punchy, soft, black & white), how shots join (straight cuts, crossfade, or fade through black) and the text style. A reel can override the grade and joins in the editor, or by asking the AI ("make it warmer"). Before grading, white balance and brightness are evened out between shots: each one moves 60% of the way towards the reel's median, within ±12% colour and a 0.8–1.25 gamma, so a deliberately moody shot keeps its feel. Crossfades borrow a few frames after each cut point, so the reel keeps its length. The look used is saved on the reel (`settings.look_used`).

## One-time setup

```bash
pip install modal fastapi
modal setup
modal secret create guestlist-video \
  SUPABASE_URL=https://<project>.supabase.co \
  SUPABASE_SERVICE_ROLE_KEY=<service role key> \
  VIDEO_WORKER_SECRET=<long random string> \
  GEMINI_API_KEY=<Google AI Studio key> \
  ANTHROPIC_API_KEY=<Anthropic API key>
cd worker/video && modal deploy modal_app.py
```

**No local machine?** GitHub can deploy instead: the `Deploy video worker` workflow runs `modal deploy` on every merge that changes `worker/video/`, and on demand from the Actions tab. Add `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` (Modal → Settings → API Tokens) as repository secrets, and create the `guestlist-video` secret in Modal's dashboard (Secrets → Create new secret → Custom) instead of with the CLI.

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

Optional overrides (secret or env): `GEMINI_MODEL` (tried first;
without it `gemini-3.5-flash`, then `gemini-3.5-flash-lite` if Google has retired the first for this
account), `VIDEO_CLAUDE_MODEL` (default `claude-opus-5-5`),
`VIDEO_CLAUDE_EFFORT` (default `low`, for scoring), `VIDEO_CLAUDE_PLAN_EFFORT`
(default `medium`, for planning), and `VIDEO_MAX_DESCRIBE_PER_FILE`
(default 400 moments per file).

### Running costs page

Every job saves one `video_usage` row when it ends: how long it ran (Modal
processing, priced per core-hour and GiB-hour at the `run_jobs` size in
`gl_video/costs.py`) and the AI calls it made (tokens per provider/model,
Claude web searches). AI adapters report through `costs.record()` /
`costs.record_claude()`; the runner calls `costs.save()` in a `finally`, so
failed jobs count too and a failed save never breaks a job.

`/video/costs` (admins only, RLS `video_is_admin()`) prices those rows with
the editable `video_cost_rates`, adds what the video buckets hold now and the
fixed plans in `video_fixed_costs`, and shows monthly totals by service. If
you change the Modal function's `cpu`/`memory`, update `CPU_CORES` /
`MEMORY_GIB` in `costs.py` too.

### Cost, roughly

* **Gemini** sends 3 small frames per usable 1–6 s moment, batched 8 moments
  per request. An hour of footage is ~1,000 moments, which is a few
  hundred thousand input tokens on Flash, typically well under $1.
* **Claude** reads only text (the brief plus one-line descriptions) in batches
  of 60 moments, with the system prompt cached. Editing the brief re-runs only
  this step.
* **Rendering** needs no AI calls; it's FFmpeg on Modal CPU (roughly 20–60 s
  of compute per 30 s reel at 1080p, more with stabilisation).
* **Planning** is one Claude call per plan (up to 220 moments as text).
* Token usage is saved per file (`video_assets.metadata.analysis.vision_usage`)
  and per project (`video_projects.analysis.llm_usage`).

## Tests

```bash
cd worker/video && pip install -r requirements.txt && python -m pytest -q
```

The tests generate real clips with FFmpeg (H.264, rotated iPhone-style HEVC
MOV, VP9 WebM, HDR, corrupt, audio-only) and check probing, proxies,
thumbnails and the job runner's retry and failure handling. The analysis tests
use synthetic footage (static, pan, shake, whip, blur, dark, cuts, moving
subjects on a still camera) to check the quality calls, and fake Gemini and
Claude providers to check matching, missing must-haves and stale-brief guards.
