"""Job runner against an in-memory fake of Supabase, using real clips."""

from gl_video import jobs


class FakeSupa:
    def __init__(self, files):
        self.files = files  # storage path -> local path
        self.tables = {"video_assets": {}, "video_jobs": {}}
        self.uploaded = {}
        self.removed = []

    def rpc(self, fn, args):
        raise AssertionError("not used")

    def update(self, table, match, values):
        row = self.tables[table][match["id"]]
        row.update(values)

    def select_one(self, table, match, columns="*"):
        r = self.tables[table].get(match["id"])
        return dict(r) if r else None

    def signed_url(self, bucket, path, expires_in=0):
        return self.files[path]

    def upload_file(self, bucket, path, local, ct):
        self.uploaded[(bucket, path)] = ct

    def remove(self, bucket, paths):
        self.removed.extend((bucket, p) for p in paths)


def setup(supa, path, attempts=1, max_attempts=3, kind="ingest"):
    supa.tables["video_assets"]["a1"] = {
        "id": "a1", "client_id": 7, "project_id": "p1", "storage_path": path,
        "status": "uploaded", "retain_until": "2000-01-01T00:00:00+00:00", "original_deleted_at": None,
    }
    row = {"id": "j1", "kind": kind, "asset_id": "a1", "attempts": attempts, "max_attempts": max_attempts}
    supa.tables["video_jobs"]["j1"] = dict(row)
    return row


def test_ingest_success(clips):
    supa = FakeSupa({"7/p1/x.mov": clips["hevc_rot"]})
    jobs.run_one(supa, setup(supa, "7/p1/x.mov"))
    a = supa.tables["video_assets"]["a1"]
    assert a["status"] == "ready"
    assert a["width"] == 1080 and a["height"] == 1920 and a["has_audio"]
    assert a["proxy_path"] == "7/p1/a1/proxy.mp4" and a["thumbnail_path"] == "7/p1/a1/thumb.jpg"
    assert ("video-derived", "7/p1/a1/proxy.mp4") in supa.uploaded
    assert supa.tables["video_jobs"]["j1"]["status"] == "done"


def test_bad_file_fails_immediately_with_friendly_message(clips):
    supa = FakeSupa({"7/p1/b.mp4": clips["corrupt"]})
    jobs.run_one(supa, setup(supa, "7/p1/b.mp4"))
    assert supa.tables["video_jobs"]["j1"]["status"] == "failed"
    a = supa.tables["video_assets"]["a1"]
    assert a["status"] == "failed" and "couldn't be read" in a["error"]


def test_transient_error_is_retried_with_backoff(clips, monkeypatch):
    supa = FakeSupa({"7/p1/x.mp4": clips["h264"]})
    def boom(*a, **k):
        raise ConnectionError("storage hiccup")
    monkeypatch.setattr(supa, "upload_file", boom)
    jobs.run_one(supa, setup(supa, "7/p1/x.mp4", attempts=1))
    j = supa.tables["video_jobs"]["j1"]
    assert j["status"] == "queued" and j["run_after"] and j["locked_by"] is None


def test_transient_error_out_of_attempts_fails(clips, monkeypatch):
    supa = FakeSupa({"7/p1/x.mp4": clips["h264"]})
    monkeypatch.setattr(supa, "upload_file", lambda *a, **k: (_ for _ in ()).throw(ConnectionError("x")))
    jobs.run_one(supa, setup(supa, "7/p1/x.mp4", attempts=3))
    assert supa.tables["video_jobs"]["j1"]["status"] == "failed"
    assert supa.tables["video_assets"]["a1"]["status"] == "failed"


def test_purge_deletes_original_only_when_expired(clips):
    supa = FakeSupa({})
    row = setup(supa, "7/p1/x.mp4", kind="purge_original")
    jobs.run_one(supa, row)
    assert supa.removed == [("video-originals", "7/p1/x.mp4")]
    assert supa.tables["video_assets"]["a1"]["original_deleted_at"]

    supa2 = FakeSupa({})
    row2 = setup(supa2, "7/p1/x.mp4", kind="purge_original")
    supa2.tables["video_assets"]["a1"]["retain_until"] = "2999-01-01T00:00:00+00:00"  # kept longer
    jobs.run_one(supa2, row2)
    assert supa2.removed == []


def test_out_of_credit_fails_at_once_with_the_plain_message(monkeypatch):
    from gl_video.vision import GEMINI_OUT_OF_CREDIT, OutOfCredit

    supa = FakeSupa({})
    row = setup(supa, "7/p1/x.mp4", kind="analyse", attempts=1)

    def spent(job):
        raise OutOfCredit('{"error": {"code": 429, "quotaId": "PerDay"}}')
    monkeypatch.setitem(jobs.HANDLERS, "analyse", spent)
    jobs.run_one(supa, row)
    j = supa.tables["video_jobs"]["j1"]
    assert j["status"] == "failed"                       # not retried: retrying can't help
    assert j["message"] == GEMINI_OUT_OF_CREDIT
    assert j["error"].splitlines()[0] == GEMINI_OUT_OF_CREDIT and "PerDay" in j["error"]


# ── Stuck-job recovery ──────────────────────────────────────────────────────

class BeatSupa(FakeSupa):
    """Records every write, and matches on status/locked_by like PostgREST."""

    def __init__(self):
        super().__init__({})
        self.writes = []

    def update(self, table, match, values):
        row = self.tables[table][match["id"]]
        if any(row.get(k) != v for k, v in match.items() if k != "id"):
            return
        self.writes.append(dict(values))
        row.update(values)


def _running(supa, attempts=1):
    row = {"id": "j1", "kind": "slow", "asset_id": None, "attempts": attempts, "max_attempts": 3,
           "status": "running", "locked_by": "w1", "locked_at": "2000-01-01T00:00:00+00:00"}
    supa.tables["video_jobs"]["j1"] = dict(row)
    return row


def test_long_job_keeps_its_lock_fresh(monkeypatch):
    import time
    supa = BeatSupa()
    monkeypatch.setattr(jobs, "BEAT_EVERY_S", 0.05)
    monkeypatch.setitem(jobs.HANDLERS, "slow", lambda job: time.sleep(0.3))
    monkeypatch.setattr(jobs._Heartbeat.__init__, "__defaults__", (0.05,))
    jobs.run_one(supa, _running(supa), "w1")
    beats = [w for w in supa.writes if set(w) == {"locked_at"}]
    assert len(beats) >= 3, "the lock was refreshed while the job ran"
    assert supa.tables["video_jobs"]["j1"]["status"] == "done"


def test_heartbeat_never_touches_a_job_taken_over_by_another_worker(monkeypatch):
    import time
    supa = BeatSupa()
    monkeypatch.setattr(jobs._Heartbeat.__init__, "__defaults__", (0.05,))

    def taken_over(job):
        supa.tables["video_jobs"]["j1"]["locked_by"] = "w2"  # stale-reclaimed and re-claimed
        time.sleep(0.25)
        supa.writes.clear()

    monkeypatch.setitem(jobs.HANDLERS, "slow", taken_over)
    jobs.run_one(supa, _running(supa), "w1")
    assert not [w for w in supa.writes if set(w) == {"locked_at"}]


def test_a_stopped_worker_hands_its_job_back_without_using_a_try(monkeypatch):
    import pytest
    supa = BeatSupa()

    def stopped(job):
        raise jobs.Shutdown("deploy")

    monkeypatch.setitem(jobs.HANDLERS, "slow", stopped)
    with pytest.raises(jobs.Shutdown):
        jobs.run_one(supa, _running(supa, attempts=2), "w1")
    j = supa.tables["video_jobs"]["j1"]
    assert j["status"] == "queued" and j["locked_by"] is None and j["locked_at"] is None
    assert j["attempts"] == 1 and "restart" in j["message"]


def test_drain_stops_claiming_after_a_shutdown_and_asks_for_the_short_stale_window(monkeypatch):
    supa = BeatSupa()
    calls = []

    def rpc(fn, args):
        calls.append(args)
        return [_running(supa)]

    supa.rpc = rpc
    monkeypatch.setitem(jobs.HANDLERS, "slow", lambda job: (_ for _ in ()).throw(jobs.Shutdown("x")))
    assert jobs.drain(supa, worker_id="w1", kinds=["slow"]) == 0
    assert len(calls) == 1 and calls[0]["p_stale_minutes"] == jobs.STALE_MINUTES == 3
    assert supa.tables["video_jobs"]["j1"]["status"] == "queued"


def test_a_hung_job_stops_being_vouched_for(monkeypatch):
    import time
    supa = BeatSupa()
    monkeypatch.setattr(jobs._Heartbeat.__init__, "__defaults__", (0.03,))
    monkeypatch.setattr(jobs, "IDLE_LIMIT_S", 0.1)

    def hung(job):
        time.sleep(0.4)  # no progress reported
        beats = [w for w in supa.writes if set(w) == {"locked_at"}]
        assert 1 <= len(beats) <= 4, "beats stop once the job looks hung"

    monkeypatch.setitem(jobs.HANDLERS, "slow", hung)
    jobs.run_one(supa, _running(supa), "w1")
    assert supa.tables["video_jobs"]["j1"]["status"] == "done"
