"""Music: tempo/beat detection on synthetic tracks, beat-sync rules, the
music mix, and the music + render jobs with a fake Supabase."""

import subprocess
import wave

import numpy as np
import pytest
from test_render import FakeSupa

from gl_video import jobs, music, render
from gl_video.media import MediaError, probe

SR = 44100


def click_track(path, bpm, seconds, intro_s=0.0, seed=0):
    """Kick-like clicks on every beat over a soft pad, after a quiet intro."""
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    t = np.arange(n) / SR
    y = 0.05 * np.sin(2 * np.pi * 220 * t) + 0.01 * rng.standard_normal(n)
    y[: int(intro_s * SR)] *= 0.05
    period = 60.0 / bpm
    k = np.arange(int(0.12 * SR))
    click = np.sin(2 * np.pi * 60 * k / SR) * np.exp(-k / (0.025 * SR)) + 0.3 * rng.standard_normal(len(k)) * np.exp(
        -k / (0.004 * SR))
    beat = intro_s
    while beat < seconds - 0.2:
        i = int(beat * SR)
        j = min(n, i + len(click))
        y[i:j] += 0.9 * click[: j - i]
        beat += period
    y = np.clip(y, -1, 1)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((y * 32767).astype(np.int16).tobytes())
    return path


@pytest.mark.parametrize("bpm", [96, 120, 128])
def test_tempo_and_beats_found(tmp_path, bpm):
    src = click_track(str(tmp_path / f"{bpm}.wav"), bpm, 20)
    info = music.analyse(src)
    assert info.bpm == pytest.approx(bpm, rel=0.03)
    gaps = np.diff(info.beats)
    assert np.median(gaps) == pytest.approx(60 / bpm, rel=0.03)
    # Beats land on the clicks (within ~2 analysis frames).
    period = 60 / bpm
    offsets = [min(b % period, period - b % period) for b in info.beats[2:-2]]
    assert np.median(offsets) < 0.05
    assert info.duration_s == pytest.approx(20, abs=0.1)


def test_quiet_intro_is_skipped(tmp_path):
    src = click_track(str(tmp_path / "intro.wav"), 110, 20, intro_s=3.0)
    info = music.analyse(src)
    assert 2.7 <= info.start_s <= 3.3, info.start_s


def test_mp3_and_bad_file(tmp_path):
    wav = click_track(str(tmp_path / "a.wav"), 120, 10)
    mp3 = str(tmp_path / "a.mp3")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", wav, "-b:a", "192k", mp3], check=True)
    assert music.analyse(mp3).bpm == pytest.approx(120, rel=0.03)
    bad = tmp_path / "bad.mp3"
    bad.write_bytes(b"not audio at all" * 100)
    with pytest.raises(MediaError):
        music.analyse(str(bad))


def test_snap_moves_cuts_onto_beats_within_limits():
    beats = [i * 0.5 for i in range(40)]  # 120 BPM
    out = music.snap_durations([1.3, 2.2, 1.9], [5, 5, 5], [False, False, False], beats)
    ends = np.cumsum(out)
    assert all(abs(e * 2 - round(e * 2)) < 1e-6 for e in ends)  # every cut on a beat
    assert out == [1.5, 2.0, 2.0]
    # Can't grow past the footage, can't shrink below 0.6 s or by more than 35 %.
    out = music.snap_durations([1.2], [1.25], [False], [0.0, 0.7, 1.5])
    assert out == [1.2]                                    # 1.5 needs more footage; 0.7 is too short a cut
    out = music.snap_durations([0.7], [5], [False], [0.0, 0.45, 2.0])
    assert out == [0.7]                                    # 0.45 would be below the minimum
    # Locked shots keep their length; later cuts still snap.
    out = music.snap_durations([1.3, 1.1], [5, 5], [True, False], beats)
    assert out[0] == 1.3 and (1.3 + out[1]) * 2 == pytest.approx(round((1.3 + out[1]) * 2))
    # No beats → unchanged.
    assert music.snap_durations([1.3, 2.0], [5, 5], [False, False], []) == [1.3, 2.0]


def test_fit_shots_moves_ends_and_keeps_starts():
    shots = [render.Shot("x", 1.0, 2.3, 1920, 1080, tail_s=3), render.Shot("x", 5.0, 7.2, 1920, 1080, tail_s=0.1)]
    out = music.fit_shots_to_beats(shots, [i * 0.5 for i in range(20)], [False, False])
    assert [s.start_s for s in out] == [1.0, 5.0]
    assert out[0].end_s == pytest.approx(2.5) and out[0].tail_s == pytest.approx(2.8)
    assert out[1].duration <= 2.2 + 0.1 + 1e-6


@pytest.fixture(scope="module")
def footage(tmp_path_factory):
    d = tmp_path_factory.mktemp("musicclips")
    clip = str(d / "clip.mp4")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=8",
                    "-f", "lavfi", "-i", "sine=frequency=500:duration=8", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                    "-c:a", "aac", clip], check=True)
    track = click_track(str(d / "track.wav"), 120, 6)  # shorter than nothing: loops if needed
    return clip, track


def test_render_with_music_keeps_length_and_has_sound(footage, tmp_path):
    clip, track = footage
    p = probe(clip)
    shots = [render.Shot(clip, 0.5, 2.0, p.width, p.height, crop={"cx0": 0.5, "cy0": 0.5}, audio={"keep": False}),
             render.Shot(clip, 3.0, 5.5, p.width, p.height, crop={"cx0": 0.5, "cy0": 0.5})]
    out = str(tmp_path / "m.mp4")
    bed = music.MusicBed(track, start_s=4.5, volume=0.8)  # starts near the end → must loop
    dur = render.render_reel(shots, "9:16", out, music=bed)
    assert abs(dur - 4.0) < 0.2, dur
    q = probe(out)
    assert q.has_audio
    # The first shot (footage muted) still has sound: the music.
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", out, "-t", "1.4", "-ac", "1", "-ar", "8000", "-f", "s16le",
                          "-"], capture_output=True, check=True).stdout
    rms = np.sqrt(np.mean(np.frombuffer(pcm, np.int16).astype(float) ** 2))
    assert rms > 300, rms


def test_music_job_then_render_on_the_beat(footage):
    clip, track = footage
    supa = FakeSupa(clip)
    supa.local["music/house/t1.wav"] = track
    supa.t["video_music_tracks"] = {"t1": {"id": "t1", "client_id": None, "title": "Upbeat", "status": "uploaded",
                                           "storage_path": "music/house/t1.wav", "active": True}}
    supa.t["video_jobs"]["m"] = {"id": "m"}
    jobs.run_one(supa, {"id": "m", "kind": "music", "payload": {"track_id": "t1"}, "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["m"]["status"] == "done", supa.t["video_jobs"]["m"]
    t = supa.t["video_music_tracks"]["t1"]
    assert t["status"] == "ready" and t["bpm"] == pytest.approx(120, rel=0.03) and len(t["beats"]) > 8

    supa.t["video_assets"]["a1"].update({"width": 1280, "height": 720, "duration_s": 8})
    supa.t["video_projects"]["p1"].update({"music_track_id": "t1", "beat_sync": True, "music_volume": 0.7})
    supa.t["video_jobs"]["j"] = {"id": "j"}
    jobs.run_one(supa, {"id": "j", "kind": "render", "reel_id": "r1", "project_id": "p1",
                        "payload": {"version": 2}, "attempts": 1, "max_attempts": 3})
    assert supa.t["video_jobs"]["j"]["status"] == "done", supa.t["video_jobs"]["j"]
    r = supa.t["video_reels"]["r1"]
    assert r["settings"]["music_used"] == {"track_id": "t1", "title": "Upbeat", "beat_sync": True, "volume": 0.7}
    assert ("video-music", "music/house/t1.wav") in supa.signed
    # Shots of 1.0 s + 1.2 s at 120 BPM: the second cut moves onto the beat at 2.0 s.
    assert abs(r["duration_s"] - 2.0) < 0.15, r["duration_s"]


def test_other_clients_or_unready_tracks_are_ignored(footage):
    from gl_video.produce import _music_for

    clip, _ = footage
    supa = FakeSupa(clip)
    supa.t["video_music_tracks"] = {
        "own": {"id": "own", "client_id": 7, "status": "ready", "active": True},
        "other": {"id": "other", "client_id": 99, "status": "ready", "active": True},
        "wip": {"id": "wip", "client_id": None, "status": "uploaded", "active": True},
    }
    project = {"client_id": 7, "music_track_id": "own", "beat_sync": True, "music_volume": 0.8}
    assert _music_for(supa, project, {})[0]["id"] == "own"
    assert _music_for(supa, project, {"music": {"track_id": None}})[0] is None       # reel: no music
    assert _music_for(supa, project, {"music": {"track_id": "other"}})[0] is None    # another client's
    assert _music_for(supa, project, {"music": {"track_id": "wip"}})[0] is None      # not analysed yet
    _, sync, vol = _music_for(supa, project, {"music": {"beat_sync": False, "volume": 9}})
    assert sync is False and vol == 1.5
