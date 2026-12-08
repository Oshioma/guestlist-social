import os
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def ff(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", *args], check=True)


@pytest.fixture(scope="session")
def clips(tmp_path_factory):
    d = tmp_path_factory.mktemp("clips")
    c = {}
    c["h264"] = str(d / "landscape.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=4",
       "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
       "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", c["h264"])
    # iPhone-style: HEVC in MOV, stored landscape with a 90° display rotation.
    c["hevc_rot"] = str(d / "portrait.mov")
    tmp = str(d / "hevc_raw.mov")
    ff("-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30000/1001:duration=3",
       "-f", "lavfi", "-i", "sine=duration=3",
       "-c:v", "libx265", "-tag:v", "hvc1", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", tmp)
    ff("-display_rotation:v:0", "90", "-i", tmp, "-c", "copy", c["hevc_rot"])
    c["webm"] = str(d / "silent.webm")
    ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25:duration=2",
       "-c:v", "libvpx-vp9", "-b:v", "500k", "-an", c["webm"])
    c["hdr"] = str(d / "hdr.mp4")
    ff("-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24:duration=2",
       "-c:v", "libx265", "-pix_fmt", "yuv420p10le",
       "-x265-params", "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
       "-color_trc", "smpte2084", "-color_primaries", "bt2020", "-colorspace", "bt2020nc", c["hdr"])
    c["corrupt"] = str(d / "broken.mp4")
    with open(c["corrupt"], "wb") as fh:
        fh.write(os.urandom(50_000))
    c["audio_only"] = str(d / "voice.mp4")
    ff("-f", "lavfi", "-i", "sine=duration=2", "-c:a", "aac", c["audio_only"])
    return c
