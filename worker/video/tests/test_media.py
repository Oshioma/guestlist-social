import subprocess

import pytest

from gl_video.media import MediaError, make_proxy, make_thumbnail, probe


def dims(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height,codec_name,pix_fmt", "-of", "csv=p=0", path],
        capture_output=True, text=True, check=True,
    ).stdout.strip().split(",")
    return out


def test_probe_h264(clips):
    p = probe(clips["h264"])
    assert (p.width, p.height) == (1920, 1080)
    assert p.video_codec == "h264" and p.has_audio and p.audio_codec == "aac"
    assert abs(p.duration_s - 4) < 0.2 and abs(p.fps - 30) < 0.01
    assert not p.is_hdr
    upd = p.as_asset_update()
    assert upd["width"] == 1920 and upd["metadata"]["container"]


def test_probe_rotated_hevc_reports_display_size(clips):
    p = probe(clips["hevc_rot"])
    assert p.video_codec == "hevc"
    assert p.rotation in (90, 270)
    assert (p.width, p.height) == (1080, 1920)
    assert abs(p.fps - 29.97) < 0.01


def test_probe_webm_without_audio(clips):
    p = probe(clips["webm"])
    assert p.video_codec == "vp9" and not p.has_audio and p.audio_codec is None


def test_probe_flags_hdr(clips):
    assert probe(clips["hdr"]).is_hdr


@pytest.mark.parametrize("key", ["corrupt", "audio_only"])
def test_probe_rejects_bad_files(clips, key):
    with pytest.raises(MediaError):
        probe(clips[key])


def test_proxy_portrait_is_upright_h264_720(clips, tmp_path):
    info = probe(clips["hevc_rot"])
    out = str(tmp_path / "proxy.mp4")
    seen = []
    make_proxy(clips["hevc_rot"], out, info, on_progress=seen.append)
    got = dims(out)
    assert got[0] == "h264"
    assert (int(got[1]), int(got[2])) == (720, 1280)  # upright, short side 720
    assert got[3] == "yuv420p"
    assert seen and max(seen) > 0.5
    # Audio kept, duration preserved.
    p = probe(out)
    assert p.has_audio and abs(p.duration_s - info.duration_s) < 0.2


def test_proxy_landscape_and_no_audio(clips, tmp_path):
    info = probe(clips["webm"])
    out = str(tmp_path / "p.mp4")
    make_proxy(clips["webm"], out, info)
    p = probe(out)
    assert (p.width, p.height) == (1280, 720) and not p.has_audio


def test_proxy_hdr_tonemapped_to_8bit(clips, tmp_path):
    info = probe(clips["hdr"])
    out = str(tmp_path / "hdr.mp4")
    make_proxy(clips["hdr"], out, info)
    assert dims(out)[3] == "yuv420p"


def test_proxy_never_upscales(tmp_path):
    src = str(tmp_path / "small.mp4")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i",
                    "testsrc2=size=640x360:rate=25:duration=1", "-c:v", "libx264",
                    "-pix_fmt", "yuv420p", src], check=True)
    out = str(tmp_path / "o.mp4")
    make_proxy(src, out, probe(src))
    assert dims(out)[1:3] == ["640", "360"]


def test_thumbnail(clips, tmp_path):
    out = str(tmp_path / "t.jpg")
    make_thumbnail(clips["hevc_rot"], out, probe(clips["hevc_rot"]))
    w, h = (int(x) for x in dims(out)[1:3])
    assert w == 640 and h > w  # portrait, upright
