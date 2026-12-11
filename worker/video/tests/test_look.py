"""Looks: preset/override resolution, shot matching maths, every grade and
text style is a valid FFmpeg filter, and transitions keep the reel length."""

import subprocess

import numpy as np
import pytest

from gl_video import look, render
from gl_video.look import Look, ShotStats
from gl_video.media import probe


def ff(*args):
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args], check=True)


def test_resolve_look_preset_then_override_and_bad_values_ignored():
    preset = {"grade": "cinematic", "transition": "crossfade", "transition_s": 0.4, "text_style": "clean",
              "match_shots": False}
    lk = look.resolve_look(preset)
    assert lk == Look("cinematic", "crossfade", 0.4, "clean", False)
    lk = look.resolve_look(preset, {"grade": "warm", "transition": "nonsense"})
    assert (lk.grade, lk.transition, lk.text_style) == ("warm", "crossfade", "clean")
    assert look.resolve_look(None) == Look()
    assert look.resolve_look({"grade": "x", "transition_s": 9}).transition_s == 1.0
    assert look.resolve_look({"transition_s": "bad"}).transition_s == 0.3


def test_stats_ignore_clipped_pixels():
    px = np.zeros((100, 3), np.uint8)
    px[:40] = 255                       # blown highlights
    px[40:] = (150, 120, 100)           # warm mid-tones
    s = look.stats_from_pixels(px)
    assert s.r > s.g > s.b


def test_match_moves_odd_shot_towards_the_others_within_limits():
    neutral = ShotStats(120, 120, 120, 0.45)
    warm_dark = ShotStats(170, 120, 80, 0.20)
    f = look.match_filters([neutral, neutral, warm_dark])
    assert f[0] == [] and f[1] == []
    mixer, gamma = f[2]
    rr = float(mixer.split("rr=")[1].split(":")[0])
    bb = float(mixer.split("bb=")[1])
    assert rr == pytest.approx(1 - look.MAX_GAIN) and bb == pytest.approx(1 + look.MAX_GAIN)  # clamped
    g = float(gamma.split("gamma=")[1])
    assert 1.0 < g <= look.GAMMA_RANGE[1]                   # brightened, but not all the way
    # Exposure skipped for shots that already get the brighten fix.
    assert all("gamma" not in x for x in look.match_filters([neutral, neutral, warm_dark],
                                                           [False, False, True])[2])
    # Nothing to match against.
    assert look.match_filters([warm_dark]) == [[]]
    assert look.match_filters([None, warm_dark]) == [[], []]


@pytest.fixture(scope="module")
def clip(tmp_path_factory):
    d = tmp_path_factory.mktemp("look")
    a = str(d / "a.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=5", "-f", "lavfi",
       "-i", "sine=frequency=330:duration=5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", a)
    b = str(d / "b.mp4")  # same scene, shot warmer and darker
    ff("-i", a, "-vf", "colorchannelmixer=rr=1.2:bb=0.8,eq=gamma=0.7", "-c:v", "libx264", "-pix_fmt", "yuv420p",
       "-c:a", "copy", b)
    return a, b


@pytest.mark.parametrize("grade", sorted(look.GRADES))
def test_every_grade_is_a_valid_filter(grade, tmp_path):
    chain = ",".join([*look.grade_filters(grade), "format=yuv420p"])
    ff("-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10:duration=0.3", "-vf", chain, str(tmp_path / "g.mp4"))


@pytest.mark.parametrize("style", look.TEXT_STYLES)
def test_every_text_style_is_a_valid_filter(style, tmp_path):
    tf = render.text_filter("Book your table", 1080, 1920, "top", str(tmp_path), "t", style)
    if tf is None:
        pytest.skip("no font / drawtext here")
    ff("-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=10:duration=0.3", "-vf", tf, str(tmp_path / "t.mp4"))


def test_measure_sees_the_warmer_shot(clip):
    a, b = clip
    sa, sb = look.measure(a, 5), look.measure(b, 5)
    assert sb.r / sb.g > sa.r / sa.g and sb.b / sb.g < sa.b / sa.g


@pytest.mark.parametrize("transition", ["cut", "crossfade", "dip"])
def test_transitions_keep_the_reel_length(clip, tmp_path, transition):
    a, b = clip
    p = probe(a)
    shots = [
        render.Shot(a, 0.5, 2.0, p.width, p.height, crop={"cx0": 0.5, "cy0": 0.5}, tail_s=3.0, text="Fresh"),
        render.Shot(b, 1.0, 2.5, p.width, p.height, crop={"cx0": 0.5, "cy0": 0.5}, tail_s=2.5),
        render.Shot(a, 3.0, 4.0, p.width, p.height, crop={"cx0": 0.5, "cy0": 0.5}, tail_s=1.0),
    ]
    out = str(tmp_path / f"{transition}.mp4")
    lk = Look(grade="cinematic", transition=transition, transition_s=0.3, text_style="clean")
    dur = render.render_reel(shots, "9:16", out, look=lk)
    assert abs(dur - 4.0) < 0.25, dur
    q = probe(out)
    assert (q.width, q.height) == (1080, 1920) and q.has_audio


def test_crossfade_without_spare_footage_is_slightly_shorter(clip, tmp_path):
    a, _ = clip
    p = probe(a)
    shots = [render.Shot(a, 0.5, 2.0, p.width, p.height, crop={"cx0": 0.5, "cy0": 0.5}),
             render.Shot(a, 3.0, 4.5, p.width, p.height, crop={"cx0": 0.5, "cy0": 0.5})]
    dur = render.render_reel(shots, "1:1", str(tmp_path / "x.mp4"), look=Look(transition="crossfade",
                                                                            transition_s=0.4))
    assert abs(dur - 2.6) < 0.2, dur
