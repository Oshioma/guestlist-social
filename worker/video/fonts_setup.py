"""Build-time font setup for the worker image (run once by modal_app).

Writes /opt/fonts/<key>-<weight>.ttf for every font and weight that
gl_video.textstyle.FONTS offers, from open-licence Google Fonts (and
DejaVu from the system). Variable fonts are cut into fixed weights with
fontTools. Every file is renamed to the family "GL <key> <weight>" so
captions (libass) can ask for an exact file by name, and the on-screen text
renderer can open it by path.

Usage: python fonts_setup.py /opt/fonts
"""

from __future__ import annotations

import io
import os
import sys
import urllib.request

OFL = "https://raw.githubusercontent.com/google/fonts/main/ofl/"

# key → {weight: source}. A source is a static file (path under OFL, or an
# absolute local path), or ("var", path under OFL) for a variable font cut
# at that weight. Must match gl_video.textstyle.FONTS (checked by a test).
SOURCES: dict[str, dict[int, object]] = {
    "classic": {400: "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                700: "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"},
    "poppins": {400: "poppins/Poppins-Regular.ttf", 500: "poppins/Poppins-Medium.ttf",
                700: "poppins/Poppins-Bold.ttf", 900: "poppins/Poppins-Black.ttf"},
    "montserrat": {w: ("var", "montserrat/Montserrat%5Bwght%5D.ttf") for w in (400, 500, 700, 900)},
    "inter": {w: ("var", "inter/Inter%5Bopsz,wght%5D.ttf") for w in (400, 500, 700, 900)},
    "oswald": {w: ("var", "oswald/Oswald%5Bwght%5D.ttf") for w in (400, 500, 700)},
    "playfair": {w: ("var", "playfairdisplay/PlayfairDisplay%5Bwght%5D.ttf") for w in (400, 500, 700, 900)},
    "anton": {400: "anton/Anton-Regular.ttf"},
    "bebas": {400: "bebasneue/BebasNeue-Regular.ttf"},
    "archivo": {400: "archivoblack/ArchivoBlack-Regular.ttf"},
    "serif": {400: "dmserifdisplay/DMSerifDisplay-Regular.ttf"},
}


def family_name(key: str, weight: int) -> str:
    return f"GL {key} {weight}"


def _fetch(src: str) -> bytes:
    if src.startswith("/"):
        with open(src, "rb") as fh:
            return fh.read()
    with urllib.request.urlopen(OFL + src, timeout=60) as r:
        return r.read()


def _rename(font, key: str, weight: int) -> None:
    fam = family_name(key, weight)
    ps = fam.replace(" ", "-")
    names = font["name"]
    for rec in list(names.names):
        if rec.nameID in (1, 2, 3, 4, 6, 16, 17, 21, 22):
            names.removeNames(nameID=rec.nameID)
    for nid, value in ((1, fam), (2, "Regular"), (3, f"{ps};gl"), (4, fam), (6, ps)):
        names.setName(value, nid, 3, 1, 0x409)
        names.setName(value, nid, 1, 0, 0)
    if "OS/2" in font:
        font["OS/2"].usWeightClass = weight
        font["OS/2"].fsSelection = (font["OS/2"].fsSelection & ~0b1100001) | 0b1000000  # REGULAR
    if "head" in font:
        font["head"].macStyle = 0


def build(out_dir: str) -> list[str]:
    from fontTools.ttLib import TTFont
    from fontTools.varLib import instancer

    os.makedirs(out_dir, exist_ok=True)
    cache: dict[str, bytes] = {}
    written = []
    for key, weights in SOURCES.items():
        for weight, src in weights.items():
            path = src[1] if isinstance(src, tuple) else src
            if path not in cache:
                cache[path] = _fetch(path)
            font = TTFont(io.BytesIO(cache[path]))
            if isinstance(src, tuple):
                axes = {a.axisTag: a for a in font["fvar"].axes}
                pins = {"wght": max(axes["wght"].minValue, min(axes["wght"].maxValue, weight))}
                for tag, axis in axes.items():
                    if tag != "wght":
                        pins[tag] = axis.defaultValue
                font = instancer.instantiateVariableFont(font, pins)
            _rename(font, key, weight)
            out = os.path.join(out_dir, f"{key}-{weight}.ttf")
            font.save(out)
            written.append(out)
    return written


if __name__ == "__main__":
    for p in build(sys.argv[1] if len(sys.argv) > 1 else "/opt/fonts"):
        print(p)
