"""Technical analysis on synthetic footage with known problems.

A textured 4K still is "filmed" by a moving 1280x720 crop window, so camera
motion is exactly known: static, smooth pan, handheld shake, a whip between
two framings, plus blurred / dark versions and a hard cut.
"""

import itertools
import subprocess

import pytest

from gl_video import analysis


def ff(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", *args], check=True)


@pytest.fixture(scope="session")
def scene(tmp_path_factory):
    d = tmp_path_factory.mktemp("scene")
    still = str(d / "still.png")
    ff("-f", "lavfi", "-i", "testsrc2=size=3840x2160", "-vf", "noise=alls=45:allf=u", "-frames:v", "1", still)
    return d, still


def film(scene, name, crop_x, crop_y="700", seconds=5, extra=""):
    d, still = scene
    out = str(d / f"{name}.mp4")
    vf = f"crop=1280:720:{crop_x}:{crop_y}" + (f",{extra}" if extra else "")
    ff("-loop", "1", "-framerate", "30", "-i", still, "-t", str(seconds), "-vf", vf,
       "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", out)
    return out


def run(path, seconds):
    return analysis.analyse_technical(path, seconds, has_audio=False)


def test_static_is_steady_sharp_usable(scene):
    segs = run(film(scene, "static", "1200"), 5)
    assert segs and all(s.usable for s in segs)
    assert all(s.technical["camera"] == "static" for s in segs)
    assert not any({"shaky", "soft_focus", "dark"} & set(s.flags) for s in segs)
    assert min(s.score_technical for s in segs) > 0.7


def test_smooth_pan_is_not_penalised(scene):
    segs = run(film(scene, "pan", "'200+t*260'"), 5)
    assert all(s.usable for s in segs)
    assert all("shaky" not in s.flags for s in segs)
    assert any("smooth_movement" in s.flags for s in segs)
    assert min(s.score_technical for s in segs) > 0.6


def test_handheld_shake_is_flagged_and_fixable(scene):
    x = "'1200+14*sin(t*31)+10*sin(t*17+1)'"
    y = "'700+10*sin(t*27+2)+8*sin(t*13)'"
    segs = run(film(scene, "shaky", x, y), 5)
    assert all("shaky" in s.flags for s in segs)
    assert all("stabilise" in s.fixable for s in segs)
    static = run(film(scene, "static2", "1200"), 5)
    assert max(s.score_technical for s in segs) < min(s.score_technical for s in static)


def test_whip_between_framings_becomes_unusable_segment(scene):
    # 2 s still, 0.6 s whip across 2000 px, 2.4 s still at the new framing.
    x = "'if(lt(t,2),200,if(lt(t,2.6),200+(t-2)/0.6*2000,2200))'"
    segs = run(film(scene, "whip", x), 5)
    rep = [s for s in segs if s.reposition]
    assert len(rep) == 1 and not rep[0].usable
    assert 1.7 <= rep[0].start_s <= 2.2 and 2.4 <= rep[0].end_s <= 2.9
    calm = [s for s in segs if not s.reposition]
    assert calm and all(s.usable for s in calm)


def test_soft_focus_flagged(scene):
    sharp = run(film(scene, "sharp", "1200"), 3)
    soft = run(film(scene, "soft", "1200", seconds=3, extra="gblur=sigma=7"), 3)
    # Soft relative to *this* file's best can't be judged within a uniformly
    # soft file, so absolute sharpness must carry it.
    assert soft[0].technical["sharpness"] < sharp[0].technical["sharpness"] / 5
    assert all("soft_focus" in s.flags and "sharpen" in s.fixable for s in soft)
    assert max(s.score_technical for s in soft) < min(s.score_technical for s in sharp)


def test_dark_flagged_and_very_dark_unusable(scene):
    dark = run(film(scene, "dark", "1200", seconds=3, extra="eq=brightness=-0.38"), 3)
    assert all("dark" in s.flags and "brighten" in s.fixable for s in dark)
    assert all(s.usable for s in dark)  # dim but visible: still eligible
    black = run(film(scene, "black", "1200", seconds=3, extra="eq=brightness=-0.9"), 3)
    assert all(not s.usable and s.unusable_reason == "Too dark to see anything" for s in black)


def test_hard_cut_detected_and_long_take_split(scene):
    d, _ = scene
    a = film(scene, "a", "200", seconds=4)
    b = str(d / "b.mp4")
    ff("-f", "lavfi", "-i", "smptehdbars=size=1280x720:rate=30:duration=4",
       "-vf", "noise=alls=30:allf=u", "-c:v", "libx264", "-pix_fmt", "yuv420p", b)
    lst = d / "list.txt"
    lst.write_text(f"file '{a}'\nfile '{b}'\n")
    cut = str(d / "cut.mp4")
    ff("-f", "concat", "-safe", "0", "-i", str(lst), "-c", "copy", cut)
    segs = run(cut, 8)
    assert {s.shot_index for s in segs} == {0, 1}
    boundary = next(s.start_s for s in segs if s.shot_index == 1)
    assert abs(boundary - 4.0) < 0.3

    long_take = run(film(scene, "long", "1200", seconds=16), 16)
    assert len(long_take) >= 3  # one file → several selectable moments
    assert all(analysis.T["min_seg_s"] <= s.duration <= analysis.T["max_seg_s"] + 0.11 for s in long_take)
    # Contiguous, no gaps or overlaps.
    for p, q in itertools.pairwise(long_take):
        assert abs(p.end_s - q.start_s) < 1e-6


def test_audio_and_keyframes(scene):
    d, still = scene
    src = str(d / "av.mp4")
    ff("-loop", "1", "-framerate", "30", "-i", still, "-f", "lavfi", "-i",
       "sine=frequency=300:duration=4,volume=0.3",
       "-t", "4", "-vf", "crop=1280:720:1200:700", "-c:v", "libx264", "-pix_fmt", "yuv420p",
       "-c:a", "aac", "-shortest", src)
    segs = analysis.analyse_technical(src, 4, has_audio=True)
    au = segs[0].technical["audio"]
    assert au["present"] and -40 < au["rms_db"] < -20 and au["silence_frac"] < 0.2
    times = [t for s in segs for t in analysis.keyframe_times(s)]
    frames = analysis.grab_keyframes(src, times)
    assert set(frames) == set(times)
    emb = analysis.embed(frames[times[0]])
    assert len(emb) == 40
    assert analysis.jpeg(frames[times[0]])[:2] == b"\xff\xd8"


def test_moving_subject_on_static_camera_is_not_shake(scene):
    # testsrc2 = static camera with objects moving inside the frame
    # (like a chef's hands or people walking past a locked-off shot).
    d, _ = scene
    p = str(d / "subjects.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=9", "-c:v", "libx264",
       "-pix_fmt", "yuv420p", p)
    segs = run(p, 9)
    assert all(s.usable and "shaky" not in s.flags for s in segs)
    assert all(s.technical["camera"] == "static" for s in segs)
