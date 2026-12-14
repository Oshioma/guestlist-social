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
