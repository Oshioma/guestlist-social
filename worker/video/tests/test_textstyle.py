"""Text styling: layering, validation, drawing, captions, and the font build."""

import importlib.util
import os

import numpy as np
import pytest
from PIL import Image

from gl_video import captions, render, textstyle
from gl_video.brand import Brand
from gl_video.look import Look
from gl_video.media import probe

HERE = os.path.dirname(__file__)


def test_clean_keeps_only_valid_values():
    raw = {"font": "montserrat", "weight": "900", "size": 9, "letter_spacing": -1, "line_height": 1.5,
           "colour": "ffcc00", "box_colour": "nope", "background": "glow", "position": "middle",
           "case": "upper", "extra": 1}
    assert textstyle.clean(raw) == {"font": "montserrat", "weight": 900, "size": 1.8, "letter_spacing": -0.05,
                                    "line_height": 1.5, "colour": "#FFCC00", "position": "middle", "case": "upper"}
    assert textstyle.clean("x") == {}
    assert textstyle.clean({"font": "comic-sans"}) == {}


def test_layers_look_brand_recipe_reel_shot():
    s = textstyle.resolve("outline")
    assert (s.font, s.background, s.position) == ("classic", "outline", None)
    s = textstyle.resolve("bold_box", Brand(font="poppins", primary="#112233"))
    assert s.font == "poppins" and s.box_colour == "#112233" and s.colour == "#FFFFFF"
    assert textstyle.resolve("bold_box", None, recipe_font="anton").font == "anton"
    assert textstyle.resolve("bold_box", Brand(font="poppins"), recipe_font="anton").font == "poppins"
    s = textstyle.resolve("bold_box", None, reel={"font": "inter", "weight": 500, "case": "upper"},
                          shot={"weight": 900, "position": "bottom"})
    assert (s.font, s.weight, s.case, s.position) == ("inter", 900, "upper", "bottom")


def test_weight_snaps_to_what_the_font_has():
    assert textstyle.nearest_weight("anton", 900) == 400
    assert textstyle.nearest_weight("oswald", 900) == 700
    assert textstyle.nearest_weight("classic", 500) == 400 or textstyle.nearest_weight("classic", 500) == 700
    assert textstyle.resolve("bold_box", None, reel={"font": "anton", "weight": 900}).weight == 400


def test_font_build_matches_the_catalogue():
    spec = importlib.util.spec_from_file_location("fonts_setup", os.path.join(HERE, "..", "fonts_setup.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert {k: tuple(sorted(v)) for k, v in mod.SOURCES.items()} == {k: v[1] for k, v in textstyle.FONTS.items()}
    assert mod.family_name("inter", 700) == "GL inter 700"


def _ink(path):
    a = np.array(Image.open(path))[:, :, 3]
    ys, xs = np.nonzero(a)
    return xs.min(), xs.max(), ys.min(), ys.max()


def test_render_png_spacing_line_height_position(tmp_path):
    base = textstyle.TextStyle(background="none")
    p0, p1 = str(tmp_path / "a.png"), str(tmp_path / "b.png")
    assert textstyle.render_png("Hello", base, 1080, 1920, "top", p0)
    wide = textstyle.TextStyle(background="none", letter_spacing=0.3)
    textstyle.render_png("Hello", wide, 1080, 1920, "top", p1)
    a, b = _ink(p0), _ink(p1)
    assert (b[1] - b[0]) > (a[1] - a[0]) * 1.3        # letter spacing widens the line

    text = "one two three four five six seven eight nine ten eleven twelve"
    tight = textstyle.TextStyle(background="none", line_height=0.9)
    loose = textstyle.TextStyle(background="none", line_height=2.0)
    textstyle.render_png(text, tight, 1080, 1920, "top", p0)
    textstyle.render_png(text, loose, 1080, 1920, "top", p1)
    assert (_ink(p1)[3] - _ink(p1)[2]) > (_ink(p0)[3] - _ink(p0)[2]) * 1.4   # line height spreads lines

    textstyle.render_png("Book now", textstyle.TextStyle(background="none"), 1080, 1920, "bottom", p0)
    assert _ink(p0)[2] > 1920 * 0.6                     # automatic bottom position
    textstyle.render_png("Book now", textstyle.TextStyle(background="none", position="middle"), 1080, 1920,
                         "bottom", p1)
    assert 1920 * 0.4 < _ink(p1)[2] < 1920 * 0.55     # the style's own position wins

    boxed = textstyle.TextStyle(background="box", box_colour="#FF0000", box_opacity=1.0)
    textstyle.render_png("Hi", boxed, 1080, 1920, "top", p0)
    px = np.array(Image.open(p0))
    assert (px[:, :, 0] == 255).sum() > 1000 and px[:, :, 3].max() == 255
    assert not textstyle.render_png("   ", base, 1080, 1920, "top", p0)


def test_wrap_caps_lines():
    from PIL import ImageFont

    font = ImageFont.truetype(textstyle.font_path("classic", 700), 80)
    lines = textstyle.wrap(font, "word " * 80, 900, 0)
    assert len(lines) == textstyle.MAX_LINES and lines[-1].endswith("…")


def test_caption_text_style_in_ass():
    line = captions.Line(start=0.0, end=1.0, words=(captions.Word(w="hello", s=0.0, e=0.5),))
    ass = captions.to_ass([line], "minimal", 1080, 1920, font="GL inter 900", bold=False,
                          custom={"size": 1.5, "letter_spacing": 0.1, "colour": "#FFCC00", "position": "top",
                                  "case": "upper"})
    style = next(ln for ln in ass.splitlines() if ln.startswith("Style: Cap,"))
    f = style.split(",")
    assert f[1] == "GL inter 900" and f[7] == "0"           # family by name, not faux bold
    assert f[3] == "&H0000CCFF" and float(f[13]) > 0 and f[18] == "8"
    assert "HELLO" in ass


def test_styled_text_is_burned_in(clips, tmp_path):
    land = probe(clips["h264"])
    shot = render.Shot(clips["h264"], 1.0, 2.0, land.width, land.height, crop={"cx0": 0.5, "cy0": 0.5},
                       text="Styled", text_style={"font": "inter", "weight": 900, "letter_spacing": 0.2,
                                                  "background": "box", "box_colour": "#FF00FF",
                                                  "box_opacity": 1.0, "position": "middle"})
    f = render.styled_text_filter(shot, 1080, 1920, str(tmp_path), 0, Look())
    if f is None:
        pytest.skip("this FFmpeg has no movie/overlay filter")
    assert "movie=filename=" in f and os.path.exists(tmp_path / "text0.png")
    out = str(tmp_path / "r.mp4")
    render.render_reel([shot], "9:16", out)
    frame = str(tmp_path / "f.png")
    os.system(f"ffmpeg -nostdin -v error -y -ss 0.5 -i {out} -frames:v 1 {frame}")
    px = np.array(Image.open(frame).convert("RGB")).astype(int)
    mid = px[900:1020, 300:780]
    magenta = (mid[:, :, 0] > 200) & (mid[:, :, 1] < 80) & (mid[:, :, 2] > 200)
    assert magenta.mean() > 0.2                          # the style's box is in the middle of the frame
