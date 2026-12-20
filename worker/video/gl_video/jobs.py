"""Job runner: claims jobs from public.video_jobs and executes them.

Claiming is atomic in Postgres (video_claim_jobs → FOR UPDATE SKIP LOCKED),
so any number of runners can work in parallel without doing a job twice.
Long jobs heartbeat (locked_at) so they aren't mistaken for dead ones.
"""

from __future__ import annotations

import logging
import os
import socket
import tempfile
import time
import traceback
from collections.abc import Callable
from datetime import datetime, timedelta, timezone

from . import costs, orient
from .background import handle_matte
from .media import MediaError, make_proxy, make_thumbnail, probe
from .pipeline import (
    ConfigError,
    handle_analyse,
    handle_match,
    handle_orient,
    handle_plan,
)
from .produce import (
    handle_edit,
    handle_export,
    handle_music,
    handle_render,
    handle_transcribe,
)
from .trends import handle_trends
from .vision import OutOfCredit

log = logging.getLogger("gl_video")

ORIGINALS = "video-originals"
DERIVED = "video-derived"
KINDS = ["ingest", "analyse", "match", "plan", "edit", "render", "export", "purge_original", "music", "transcribe", "orient", "trends", "matte"]
HEARTBEAT_S = 10


def now_iso(delta_s: float = 0) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=delta_s)).isoformat()


class Job:
    def __init__(self, supa, row: dict):
        self.supa = supa
        self.row = row
        self.id = row["id"]
        self._last_beat = 0.0

    def progress(self, pct: int, message: str | None = None, force: bool = False) -> None:
        t = time.monotonic()
        if not force and t - self._last_beat < HEARTBEAT_S:
            return
        self._last_beat = t
        values = {"progress": max(0, min(100, int(pct))), "locked_at": now_iso()}
        if message is not None:
            values["message"] = message
        self.supa.update("video_jobs", {"id": self.id}, values)


def derived_prefix(asset: dict) -> str:
    return f"{asset['client_id']}/{asset.get('project_id') or 'library'}/{asset['id']}"


def handle_ingest(job: Job) -> None:
    supa = job.supa
    asset = supa.select_one("video_assets", {"id": job.row["asset_id"]})
    if not asset:
        return  # deleted meanwhile — nothing to do
    supa.update("video_assets", {"id": asset["id"]}, {"status": "processing", "error": None})
    job.progress(2, "Reading video", force=True)

    src = supa.signed_url(ORIGINALS, asset["storage_path"])
    info = probe(src)
    supa.update("video_assets", {"id": asset["id"]}, info.as_asset_update())

    prefix = derived_prefix(asset)
    with tempfile.TemporaryDirectory() as tmp:
        thumb = os.path.join(tmp, "thumb.jpg")
        proxy = os.path.join(tmp, "proxy.mp4")
        job.progress(5, "Making thumbnail", force=True)
        make_thumbnail(src, thumb, info)
        if orient.normalise(asset.get("upright_turn")):  # already known sideways: keep the thumbnail upright
            with open(thumb, "rb") as fh:
                data = orient.rotate_jpeg(fh.read(), asset["upright_turn"])
            with open(thumb, "wb") as fh:
                fh.write(data)
        supa.upload_file(DERIVED, f"{prefix}/thumb.jpg", thumb, "image/jpeg")
        supa.update("video_assets", {"id": asset["id"]}, {"thumbnail_path": f"{prefix}/thumb.jpg"})

        job.progress(8, "Making preview", force=True)
        make_proxy(src, proxy, info, on_progress=lambda f: job.progress(8 + int(f * 87), "Making preview"))
        job.progress(96, "Saving preview", force=True)
        supa.upload_file(DERIVED, f"{prefix}/proxy.mp4", proxy, "video/mp4")

    supa.update(
        "video_assets", {"id": asset["id"]},
        {"proxy_path": f"{prefix}/proxy.mp4", "status": "ready", "error": None},
    )


def handle_purge_original(job: Job) -> None:
    supa = job.supa
    asset = supa.select_one("video_assets", {"id": job.row["asset_id"]})
    if not asset or asset.get("original_deleted_at"):
        return
    # Re-check: someone may have pressed "Keep 90 more days" after the sweep.
    retain = datetime.fromisoformat(asset["retain_until"].replace("Z", "+00:00"))
    if retain > datetime.now(timezone.utc):
        return
    supa.remove(ORIGINALS, [asset["storage_path"]])
    supa.update("video_assets", {"id": asset["id"]}, {"original_deleted_at": now_iso()})


HANDLERS: dict[str, Callable[[Job], None]] = {
    "ingest": handle_ingest,
    "analyse": handle_analyse,
    "match": handle_match,
    "plan": handle_plan,
    "edit": handle_edit,
    "render": handle_render,
    "export": handle_export,
    "purge_original": handle_purge_original,
    "music": handle_music,
    "transcribe": handle_transcribe,
    "orient": handle_orient,
    "trends": handle_trends,
    "matte": handle_matte,
}


def _fail(job: Job, err: Exception) -> None:
    supa = job.supa
    row = job.row
    permanent = isinstance(err, (MediaError, ConfigError, OutOfCredit))
    out_of_attempts = row["attempts"] >= row["max_attempts"]
    friendly = str(err) if permanent else "Processing failed. We'll retry automatically."
    if permanent or out_of_attempts:
        if not permanent:
            friendly = "Processing failed after several attempts. Try again, or re-export the file."
        supa.update("video_jobs", {"id": job.id}, {
            # First line is what people see; Google's own words follow for staff.
            "status": "failed", "error": "\n".join(filter(None, [str(err), getattr(err, "detail", "")]))[:2000],
            "message": friendly, "locked_at": None,
        })
        if row.get("asset_id") and row["kind"] == "ingest":
            supa.update("video_assets", {"id": row["asset_id"]}, {"status": "failed", "error": friendly})
    else:
        backoff = 60 * (2 ** (row["attempts"] - 1))  # 1, 2, 4 min…
        supa.update("video_jobs", {"id": job.id}, {
            "status": "queued", "run_after": now_iso(backoff), "error": str(err)[:2000],
            "message": friendly, "locked_at": None, "locked_by": None,
        })


def run_one(supa, row: dict) -> None:
    job = Job(supa, row)
    handler = HANDLERS.get(row["kind"])
    costs.take()  # start this job's tally from zero
    started = time.monotonic()
    try:
        if not handler:
            raise MediaError(f"Unknown job kind {row['kind']}")
        handler(job)
        supa.update("video_jobs", {"id": job.id}, {
            "status": "done", "progress": 100, "message": "Done", "locked_at": None,
        })
    except Exception as err:  # noqa: BLE001 — every failure is recorded on the job
        log.error("job %s (%s) failed: %s\n%s", job.id, row["kind"], err, traceback.format_exc())
        _fail(job, err)
    finally:
        costs.save(supa, row, time.monotonic() - started)


def drain(supa, worker_id: str | None = None, max_seconds: float = 3300, kinds: list[str] = KINDS) -> int:
    """Claim and run jobs one at a time until the queue is empty or time runs out."""
    worker_id = worker_id or f"{socket.gethostname()}-{os.getpid()}"
    started = time.monotonic()
    done = 0
    while time.monotonic() - started < max_seconds:
        rows = supa.rpc("video_claim_jobs", {"p_worker": worker_id, "p_kinds": kinds, "p_limit": 1}) or []
        if not rows:
            break
        run_one(supa, rows[0])
        done += 1
    return done
