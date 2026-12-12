"""Captions: transcription (tiny Whisper model on synthetic speech), mapping
words onto the reel, line grouping, ASS/SRT output that FFmpeg accepts,
corrections, and the transcribe + render + export jobs end to end."""

import subprocess
import zipfile

import pytest
from test_render import FakeSupa

from gl_video import captions, jobs
from gl_video.captions import Line, Span, Word
from gl_video.media import probe

SPEECH = "Welcome to the Garden Kitchen. Fresh pasta made every morning. Book your table tonight."


def ff(*args):
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args], check=True)


@pytest.fixture(scope="module")
def whisper():
    pytest.importorskip("faster_whisper")
    old = captions.MODEL_NAME
    captions.MODEL_NAME, captions._model = "tiny", None
    yield
    captions.MODEL_NAME, captions._model = old, None


@pytest.fixture(scope="module")
def talking(tmp_path_factory):
    """8 s of picture with someone (flite) talking over the first ~5 s."""
    d = tmp_path_factory.mktemp("talk")
    out = str(d / "talk.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=8", "-f", "lavfi",
       "-i", f"flite=text='{SPEECH}':voice=slt", "-filter_complex", "[1:a]aresample=48000,apad[a]",
       "-map", "0:v", "-map", "[a]", "-t", "8", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", out)
    return out


def test_transcribe_gets_words_with_times(whisper, talking):
    t = captions.transcribe(talking)
    text = " ".join(w["w"] for w in t["words"]).lower()
    for word in ("welcome", "garden", "pasta", "table"):
        assert word in text, text
    starts = [w["s"] for w in t["words"]]
    assert starts == sorted(starts) and 0 <= starts[0] < 1.0 and t["words"][-1]["e"] < 6.5
    assert t["language"] == "en"


def test_reel_words_follow_each_shot_and_skip_muted_ones():
    tr = {"a": {"words": [{"w": "one", "s": 1.0, "e": 1.4}, {"w": "two", "s": 2.0, "e": 2.4},
                          {"w": "three", "s": 5.0, "e": 5.5}, {"w": "edge", "s": 2.9, "e": 3.5}]}}
    spans = [Span("a", 0.5, 2.5, 0.0, True),     # one, two → reel 0.5 and 1.5
             Span("a", 4.8, 6.0, 2.0, False),    # muted: "three" not captioned
             Span("a", 4.8, 6.0, 3.2, True)]     # same moment with sound
    got = [(w.w, w.s) for w, _ in captions.reel_words(spans, tr)]
    assert got == [("one", 0.5), ("two", 1.5), ("three", 3.4)]  # "edge" is mostly outside → dropped


def test_lines_break_on_punctuation_pauses_length_and_shots():
    sp1, sp2 = Span("a", 0, 10, 0, True), Span("b", 0, 10, 10, True)
    ws = [(Word("Fresh", 0.0, 0.3), sp1), (Word("pasta.", 0.3, 0.7), sp1), (Word("Made", 0.8, 1.0), sp1),
          (Word("every", 1.0, 1.2), sp1), (Word("single", 1.2, 1.5), sp1), (Word("morning", 1.5, 1.9), sp1),
          (Word("Book", 3.0, 3.2), sp1), (Word("now", 10.1, 10.4), sp2)]
    lines = captions.group_lines(ws)
    assert [ln.text for ln in lines] == ["Fresh pasta.", "Made every single", "morning", "Book", "now"]
    assert lines[0].end == pytest.approx(0.8)   # held until the next line starts
    assert lines[2].end == pytest.approx(2.5)   # pause → held 0.6 s, not until 3.0
    assert lines[4].asset_id == "b" and lines[4].src_start == pytest.approx(0.1)


@pytest.mark.parametrize("style", captions.STYLES)
def test_ass_styles_burn_in(style, tmp_path):
    lines = [Line(0.0, 0.8, (Word("Fresh", 0.0, 0.3), Word("pasta", 0.3, 0.8))),
             Line(0.9, 1.5, (Word("Book{now}", 0.9, 1.5),))]
    ass = tmp_path / "c.ass"
    ass.write_text(captions.to_ass(lines, style, 1080, 1920), encoding="utf-8")
    plain, burned = str(tmp_path / "a.png"), str(tmp_path / "b.png")
    ff("-f", "lavfi", "-i", "color=c=0x336699:size=1080x1920:rate=10:duration=1", "-ss", "0.5", "-frames:v", "1", plain)
    ff("-f", "lavfi", "-i", "color=c=0x336699:size=1080x1920:rate=10:duration=1", "-vf", f"subtitles=filename={ass}",
       "-ss", "0.5", "-frames:v", "1", burned)
    with open(plain, "rb") as a, open(burned, "rb") as b:
        assert a.read() != b.read(), "nothing was drawn"


def test_srt_format():
    srt = captions.to_srt([Line(0.0, 1.25, (Word("Hi", 0, 1),)), Line(61.5, 63.0, (Word("there", 61.5, 63),))])
    assert srt.startswith("1\n00:00:00,000 --> 00:00:01,250\nHi\n")
    assert "2\n00:01:01,500 --> 00:01:03,000\nthere\n" in srt


def test_correction_replaces_words_and_keeps_timing():
    t = {"words": [{"w": "Welcome", "s": 0.0, "e": 0.5}, {"w": "to", "s": 0.5, "e": 0.7},
                   {"w": "the", "s": 0.7, "e": 0.8}, {"w": "Gardin", "s": 0.8, "e": 1.1},
                   {"w": "Kitchin", "s": 1.1, "e": 1.5}, {"w": "Fresh", "s": 2.0, "e": 2.3}]}
    fixed = captions.apply_correction(t, 0.8, 1.5, "Garden Kitchen")
    assert [w["w"] for w in fixed["words"]] == ["Welcome", "to", "the", "Garden", "Kitchen", "Fresh"]
    assert fixed["words"][3]["s"] == pytest.approx(0.8) and fixed["words"][4]["e"] == pytest.approx(1.5)
    gone = captions.apply_correction(t, 0.8, 1.5, "")
    assert [w["w"] for w in gone["words"]] == ["Welcome", "to", "the", "Fresh"]
    assert captions.apply_correction(t, 9, 10, "x") == t   # nothing there → unchanged


def test_transcribe_job_then_captioned_render_and_export(whisper, talking):
    supa = FakeSupa(talking)
    p = probe(talking)
    supa.t["video_assets"]["a1"].update({"width": p.width, "height": p.height, "duration_s": 8,
                                         "has_audio": True, "transcript": None, "transcribed_at": None})
    # Transcribe job saves the words on the file.
    supa.t["video_jobs"]["t"] = {"id": "t"}
    jobs.run_one(supa, {"id": "t", "kind": "transcribe", "asset_id": "a1", "project_id": "p1",
                        "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["t"]["status"] == "done", supa.t["video_jobs"]["t"]
    words = supa.t["video_assets"]["a1"]["transcript"]["words"]
    assert len(words) > 8 and supa.t["video_assets"]["a1"]["transcribed_at"]

    # Two shots from the talking part; the second one muted → only shot 1 is captioned.
    supa.t["video_edit_decisions"]["d1"].update({"src_start_s": 0.0, "src_end_s": 2.5, "audio": {"keep": True}})
    supa.t["video_edit_decisions"]["d2"].update({"src_start_s": 3.0, "src_end_s": 5.0, "audio": {"keep": False}})
    supa.t["video_projects"]["p1"].update({"captions": True, "caption_style": "karaoke"})
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "render", "reel_id": "r1", "project_id": "p1",
                        "payload": {"version": 2}, "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j"]["status"] == "done", supa.t["video_jobs"]["j"]
    r = supa.t["video_reels"]["r1"]
    assert r["captions_path"] == "7/p1/reels/r1/v2.srt"
    lines = r["settings"]["caption_lines"]
    assert lines and all(ln["end"] <= 2.6 for ln in lines)         # nothing from the muted shot
    assert "welcome" in " ".join(ln["text"] for ln in lines).lower()
    assert r["settings"]["captions_used"] == {"style": "karaoke", "lines": len(lines)}
    with open(supa.store["7/p1/reels/r1/v2.srt"], encoding="utf-8") as fh:
        assert fh.read().startswith("1\n00:00:00")

    supa.t["video_jobs"]["e"] = {"id": "e"}
    jobs.run_one(supa, {"id": "e", "kind": "export", "project_id": "p1", "attempts": 1, "max_attempts": 3})
    zpath = next(v for k, v in supa.store.items() if k.endswith(".zip"))
    names = zipfile.ZipFile(zpath).namelist()
    assert any(n.endswith(".srt") for n in names), names


def test_captions_choice_reel_overrides_project():
    from gl_video.produce import _captions_for

    project = {"captions": True, "caption_style": "boxed"}
    assert _captions_for(project, {}) == (True, "boxed")
    assert _captions_for(project, {"captions": {"enabled": False}}) == (False, "boxed")
    assert _captions_for({"captions": False}, {"captions": {"enabled": True, "style": "minimal"}}) == (True, "minimal")
    assert _captions_for(project, {"captions": {"style": "comic-sans"}}) == (True, "bold")
