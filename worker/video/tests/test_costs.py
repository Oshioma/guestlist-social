"""Usage bookkeeping for the running-costs page."""

from types import SimpleNamespace

from gl_video import costs, jobs


def test_record_and_take_resets():
    costs.take()
    costs.record("gemini", "gemini-3.5-flash", input_tokens=1000, output_tokens=200)
    costs.record("gemini", "gemini-3.5-flash", input_tokens=500, output_tokens=100)
    costs.record_claude("claude-opus-5-5", SimpleNamespace(
        input_tokens=300, cache_creation_input_tokens=50, output_tokens=80, cache_read_input_tokens=900,
        server_tool_use=SimpleNamespace(web_search_requests=3)))
    rows = {r["provider"]: r for r in costs.take()}
    assert rows["gemini"] == {"provider": "gemini", "model": "gemini-3.5-flash", "requests": 2,
                              "input_tokens": 1500, "output_tokens": 300, "cache_read_tokens": 0, "web_searches": 0}
    c = rows["claude"]
    assert (c["input_tokens"], c["output_tokens"], c["cache_read_tokens"], c["web_searches"]) == (350, 80, 900, 3)
    assert costs.take() == []


def test_record_never_raises():
    costs.record("gemini", "m", input_tokens="lots")   # bad numbers are logged, not raised
    costs.take()


class Supa:
    def __init__(self):
        self.rows = []
        self.updated = []

    def insert(self, table, rows):
        self.rows += [(table, r) for r in rows]

    def update(self, table, match, values):
        self.updated.append((table, values))


def test_every_job_saves_its_usage(monkeypatch):
    def handler(job):
        costs.record("gemini", "g", input_tokens=10, output_tokens=5)
    monkeypatch.setitem(jobs.HANDLERS, "analyse", handler)
    supa = Supa()
    costs.record("claude", "stale", input_tokens=99)          # from before this job: not counted
    jobs.run_one(supa, {"id": "j1", "kind": "analyse", "project_id": "p1", "asset_id": "a1",
                        "attempts": 1, "max_attempts": 3})
    table, row = supa.rows[0]
    assert table == "video_usage" and row["job_id"] == "j1" and row["kind"] == "analyse"
    assert row["project_id"] == "p1" and row["compute_s"] >= 0
    assert row["cpu_cores"] == costs.CPU_CORES and row["memory_gib"] == costs.MEMORY_GIB
    assert [a["provider"] for a in row["ai"]] == ["gemini"]


def test_failed_job_still_saves_usage(monkeypatch):
    def boom(job):
        costs.record("gemini", "g", input_tokens=10)
        raise RuntimeError("nope")
    monkeypatch.setitem(jobs.HANDLERS, "analyse", boom)
    supa = Supa()
    jobs.run_one(supa, {"id": "j2", "kind": "analyse", "project_id": "p1", "asset_id": "a1",
                        "attempts": 1, "max_attempts": 3})
    assert supa.rows[0][1]["ai"][0]["input_tokens"] == 10


def test_saving_usage_never_breaks_a_job(monkeypatch):
    monkeypatch.setitem(jobs.HANDLERS, "analyse", lambda job: None)
    supa = Supa()
    monkeypatch.setattr(supa, "insert", lambda *a: (_ for _ in ()).throw(ConnectionError("down")))
    jobs.run_one(supa, {"id": "j3", "kind": "analyse", "project_id": "p1", "asset_id": "a1",
                        "attempts": 1, "max_attempts": 3})
    assert ("video_jobs", {"status": "done", "progress": 100, "message": "Done", "locked_at": None}) in supa.updated
