import subprocess

import numpy as np
import pytest
from test_render import FakeSupa

from gl_video import brand, captions, jobs, render
from gl_video.brand import Brand


def ff(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", *args], check=True)


def frame(path, t, w, h):
    out = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-ss", f"{t:.3f}", "-i", path, "-frames:v", "1",
                          "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], capture_output=True, check=True).stdout
    return np.frombuffer(out, np.uint8).reshape(h, w, 3).astype(int)


@pytest.fixture(scope="module")
def media(tmp_path_factory):
    d = tmp_path_factory.mktemp("brand")
    clip = str(d / "grey.mp4")
    # Flat grey footage, so the logo and end card are easy to find.
    ff("-f", "lavfi", "-i", "color=c=0x808080:s=1280x720:r=30:d=4", "-f", "lavfi", "-i", "sine=duration=4",
       "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip)
    logo = str(d / "logo.png")
    # Solid red square on a transparent canvas.
    ff("-f", "lavfi", "-i", "color=c=red@1.0:s=200x200,format=rgba", "-f", "lavfi",
       "-i", "color=c=black@0.0:s=400x400,format=rgba", "-filter_complex", "[1][0]overlay=100:100,format=rgba",
       "-frames:v", "1", logo)
    return {"clip": clip, "logo": logo}


# ── Pure helpers ───────────────────────────────────────────────────────────


def test_colours():
    assert brand.hex_colour("ff00aa") == "#FF00AA"
    assert brand.hex_colour("#12abEF") == "#12ABEF"
    assert brand.hex_colour("red") is None and brand.hex_colour(None) is None
    assert brand.text_on("#FFFFFF") == "#000000"
    assert brand.text_on("#000000") == "#FFFFFF"
    assert brand.text_on("#FFE500") == "#000000"   # yellow → dark text
    assert brand.text_on("#1F3A93") == "#FFFFFF"   # navy → white text
    assert brand.ass_colour("#FF8000") == "&H000080FF"
    assert brand.ass_colour("#FF8000", 0.5) == "&H800080FF"
    assert brand.ff_colour("#ff8000", 0.85) == "0xFF8000@0.85"


def test_resolve_brand():
    assert brand.resolve_brand(None) is None
    assert brand.resolve_brand({}) is None                              # nothing to apply
    assert brand.resolve_brand({"watermark": True}) is None             # watermark but no logo
    b = brand.resolve_brand({"primary_color": "#112233", "logo_scale": 9, "logo_opacity": -1,
                             "logo_position": "middle", "font": "comic", "end_card_s": 30})
    assert b.primary == "#112233" and b.scale == 0.35 and b.opacity == 0.2
    assert b.position == "top_right" and b.font == "classic" and b.end_s == 5.0
    assert not b.watermark and not b.has_end_card
    b = brand.resolve_brand({"watermark": False, "end_card": True}, "/x/logo.png")
    assert not b.watermark and b.has_end_card                           # logo used on the card only
    b = brand.resolve_brand({"end_card": True, "end_card_text": "  @guestlist  "})
    assert b.has_end_card and b.end_text == "@guestlist"


def test_logo_position_clear_of_platform_ui():
    assert brand.logo_xy("top_left", 1080, 1920) == ("49", "115")
    x, y = brand.logo_xy("bottom_right", 1080, 1920)
    assert x == "W-w-49" and y == "H-h-422"                             # above the buttons/caption area
    assert brand.logo_xy("bottom_left", 1920, 1080) == ("86", "H-h-86")


def test_captions_use_brand_font_and_colours():
    words = [captions.Word("hello", 0.0, 0.4), captions.Word("there", 0.5, 0.9)]
    lines = [captions.Line(0.0, 1.0, words, "a", 0.0, 1.0)]
    plain = captions.to_ass(lines, "karaoke", 1080, 1920)
    assert "Style: Cap,DejaVu Sans," in plain and "&H0000E5FF" in plain
    branded = captions.to_ass(lines, "karaoke", 1080, 1920, font="Anton", bold=False, accent="#FF0066")
    assert "Style: Cap,Anton," in branded and "\\c&H006600FF&" in branded and "&H0000E5FF" not in branded
    boxed = captions.to_ass(lines, "boxed", 1080, 1920, primary="#FFE500")
    style = next(ln for ln in boxed.splitlines() if ln.startswith("Style: Cap"))
    # Dark text on a yellow box.
    assert style.split(",")[3] == "&H00000000" and style.split(",")[5] == "&H1A00E5FF"


def test_text_overlay_uses_brand_colour(tmp_path):
    f = render.text_filter("Book now", 1080, 1920, "bottom", str(tmp_path), "t", "bold_box",
                           Brand(primary="#FFFFFF"))
    if f is None:
        pytest.skip("drawtext not available")
    assert "boxcolor=0xFFFFFF@0.88" in f and "fontcolor=0x000000@1.00" in f
    assert "boxcolor=black@0.45" in render.text_filter("Hi", 1080, 1920, "top", str(tmp_path), "u")


# ── Rendering ──────────────────────────────────────────────────────────────


def shots(clip):
    return [render.Shot(src=clip, start_s=0.2, end_s=1.4, src_w=1280, src_h=720, tail_s=2.0, asset_id="a"),
            render.Shot(src=clip, start_s=2.0, end_s=3.0, src_w=1280, src_h=720, tail_s=1.0, asset_id="a")]


def test_watermark_and_end_card(media, tmp_path):
    out = str(tmp_path / "branded.mp4")
    b = Brand(logo=media["logo"], watermark=True, position="top_right", scale=0.2, opacity=1.0,
              end_card=True, end_text="@guestlist", end_s=1.5, end_bg="#102030")
    dur = render.render_reel(shots(media["clip"]), "9:16", out, brand=b)
    assert abs(dur - (2.2 + 1.5)) < 0.25

    early = frame(out, 0.5, 1080, 1920)
    # Logo: 216 px wide, 49 px from the right, 115 px from the top; red middle.
    r, g, bl = early[115 + 54, 1080 - 49 - 108]
    assert r > 180 and g < 80 and bl < 80
    # Rest of the frame is the grey footage, untouched.
    assert abs(early[960, 540] - 128).max() < 20
    assert abs(early[115 + 54, 1080 - 49 - 230] - 128).max() < 20       # transparent part of the logo

    card = frame(out, dur - 0.2, 1080, 1920)
    assert abs(card[60, 60] - [16, 32, 48]).max() < 12                  # brand background
    assert abs(card[60, 1080 - 49 - 108] - [16, 32, 48]).max() < 12     # no corner watermark on the card
    cy = int(1920 / 2 - 1920 * 0.06)
    r, g, bl = card[cy, 540]
    assert r > 180 and g < 80 and bl < 80                               # big logo in the middle


def test_end_card_with_crossfade_keeps_length(media, tmp_path):
    from gl_video.look import Look

    out = str(tmp_path / "fade.mp4")
    b = Brand(end_card=True, end_text="Book now", end_s=1.5, end_bg="#FFFFFF")
    dur = render.render_reel(shots(media["clip"]), "1:1", out, brand=b,
                             look=Look(transition="fade", transition_s=0.3))
    assert abs(dur - (2.2 + 1.5)) < 0.3
    assert frame(out, dur - 0.1, 1080, 1080)[40, 40].min() > 235        # white card at the end


def test_no_brand_is_unchanged(media, tmp_path):
    out = str(tmp_path / "plain.mp4")
    dur = render.render_reel(shots(media["clip"]), "9:16", out)
    assert abs(dur - 2.2) < 0.2
    assert abs(frame(out, 0.5, 1080, 1920)[169, 923] - 128).max() < 20


def test_render_job_applies_client_kit(media, tmp_path):
    supa = FakeSupa(media["clip"])
    supa.t["video_assets"]["a1"].update({"width": 1280, "height": 720, "duration_s": 4})
    supa.t["video_brand_kits"] = {7: {"client_id": 7, "logo_path": "7/logo.png", "watermark": True,
                                      "logo_position": "bottom_left", "primary_color": "#FFE500",
                                      "font": "anton", "end_card": True, "end_card_text": "@guestlist",
                                      "end_card_s": 1.0}}
    supa.store["7/logo.png"] = media["logo"]
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "render", "reel_id": "r1", "project_id": "p1",
                        "payload": {"version": 2}, "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j"]["status"] == "done", supa.t["video_jobs"]["j"]
    r = supa.t["video_reels"]["r1"]
    assert r["settings"]["branding_used"] == {"watermark": True, "font": "anton", "primary": "#FFE500",
                                              "accent": None, "end_card": True}
    assert abs(r["duration_s"] - 3.2) < 0.3                              # 2.2 s of shots + 1 s card

    # Branding off for this reel → plain render.
    supa.t["video_reels"]["r1"].update({"version": 3, "status": "queued",
                                        "settings": {**r["settings"], "branding": {"enabled": False}}})
    supa.t["video_jobs"]["k"] = {"id": "k"}
    jobs.run_one(supa, {"id": "k", "kind": "render", "reel_id": "r1", "project_id": "p1",
                        "payload": {"version": 3}, "attempts": 1, "max_attempts": 3})
    r = supa.t["video_reels"]["r1"]
    assert r["settings"]["branding_used"] is None and abs(r["duration_s"] - 2.2) < 0.3


def test_missing_logo_file_does_not_fail_the_render(media):
    supa = FakeSupa(media["clip"])
    supa.t["video_assets"]["a1"].update({"width": 1280, "height": 720, "duration_s": 4})
    supa.t["video_brand_kits"] = {7: {"client_id": 7, "logo_path": "7/gone.png", "primary_color": "#000000"}}
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "render", "reel_id": "r1", "project_id": "p1",
                        "payload": {"version": 2}, "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j"]["status"] == "done", supa.t["video_jobs"]["j"]
    assert supa.t["video_reels"]["r1"]["settings"]["branding_used"]["watermark"] is False
