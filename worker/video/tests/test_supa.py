"""Supa client paging: every table is paged in a stable order by its real key."""

from gl_video.supa import Supa


class Resp:
    def __init__(self, rows):
        self._rows = rows

    def raise_for_status(self):
        pass

    def json(self):
        return self._rows


class FakeSession:
    def __init__(self, pages):
        self.pages = list(pages)
        self.calls = []

    def get(self, url, params=None, timeout=None):
        self.calls.append((url, dict(params)))
        return Resp(self.pages.pop(0))


def client(pages):
    c = Supa(url="https://x.supabase.co", key="k")
    c.s = FakeSession(pages)
    return c


def test_tables_with_an_id_order_by_id():
    c = client([[{"id": 1}]])
    assert c.select_many("video_segments", {"asset_id": "eq.a"}) == [{"id": 1}]
    assert c.s.calls[0][1]["order"] == "id"


def test_match_scores_order_by_their_composite_key_and_page():
    # video_segment_matches has no id column: ordering by id was a 400 from PostgREST.
    c = client([[{"segment_id": i} for i in range(2)], [{"segment_id": 2}]])
    rows = c.select_many("video_segment_matches", {"project_id": "eq.p"}, "segment_id", page=2)
    assert len(rows) == 3
    assert [p["order"] for _, p in c.s.calls] == ["project_id,segment_id"] * 2
    assert [p["offset"] for _, p in c.s.calls] == ["0", "2"]


def test_explicit_order_wins():
    c = client([[]])
    c.select_many("video_edit_decisions", {"reel_id": "eq.r", "order": "position"})
    assert c.s.calls[0][1]["order"] == "position"
