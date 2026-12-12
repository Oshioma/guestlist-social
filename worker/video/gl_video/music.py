"""Music: read a track's tempo and beats, nudge a reel's cuts onto the beat,
and mix the music under the footage's own sound.

Beat tracking is plain numpy (no librosa): a spectral-flux onset envelope,
tempo from its autocorrelation (with a gentle preference for ~120 BPM), then
Ellis-style dynamic programming to place beats that sit on onsets while
keeping a steady tempo.

Beat sync only moves cuts a little: a shot can get at most 35 % shorter or
longer, never shorter than 0.6 s, never longer than the footage allows, and
locked shots keep their exact length.
"""

from __future__ import annotations

import subprocess
from dataclasses import dataclass, replace

import numpy as np

from .media import MediaError

SR = 22050
HOP = 512
FRAME = 1024
MAX_ANALYSE_S = 600
BPM_RANGE = (60.0, 180.0)
MIN_SHOT_S = 0.6
MAX_CHANGE = 0.35


@dataclass(frozen=True)
class TrackInfo:
    duration_s: float
    bpm: float
    beats: list[float]
    start_s: float


# ── Analysis ───────────────────────────────────────────────────────────────


def decode(src: str, max_s: float = MAX_ANALYSE_S) -> np.ndarray:
    proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", src, "-t", str(max_s), "-vn", "-ac", "1", "-ar", str(SR),
         "-f", "f32le", "-"],
        capture_output=True, check=False,
    )
    if proc.returncode != 0 or len(proc.stdout) < SR * 4:
        raise MediaError("This file couldn't be read as music. Try an MP3, WAV or M4A.")
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def onset_envelope(y: np.ndarray) -> np.ndarray:
    n = 1 + max(0, (len(y) - FRAME) // HOP)
    idx = np.arange(FRAME)[None, :] + HOP * np.arange(n)[:, None]
    frames = y[idx] * np.hanning(FRAME)[None, :]
    mag = np.log1p(1000.0 * np.abs(np.fft.rfft(frames, axis=1)))
    flux = np.maximum(0.0, np.diff(mag, axis=0)).sum(axis=1)
    flux = np.concatenate([[0.0], flux])
    # Remove the slowly varying part so loud passages don't dominate.
    w = 16
    local = np.convolve(flux, np.ones(2 * w + 1) / (2 * w + 1), mode="same")
    env = np.maximum(0.0, flux - local)
    sd = env.std()
    return env / sd if sd > 0 else env


def estimate_tempo(env: np.ndarray) -> float:
    fps = SR / HOP
    lo = int(fps * 60 / BPM_RANGE[1])
    hi = int(fps * 60 / BPM_RANGE[0]) + 1
    x = env - env.mean()
    ac = np.correlate(x, x, mode="full")[len(x) - 1:]
    if len(ac) <= hi + 1 or ac[0] <= 0:
        return 120.0
    lags = np.arange(lo, hi + 1)
    bpms = 60 * fps / lags
    prior = np.exp(-0.5 * (np.log2(bpms / 120.0) / 0.9) ** 2)
    score = ac[lags] / ac[0] * prior
    k = int(np.argmax(score))
    lag = float(lags[k])
    if 0 < k < len(lags) - 1:  # parabolic refinement
        a, b, c = score[k - 1], score[k], score[k + 1]
        den = a - 2 * b + c
        if den != 0:
            lag += 0.5 * (a - c) / den
    return round(60 * fps / lag, 2)


def track_beats(env: np.ndarray, bpm: float, tightness: float = 100.0) -> np.ndarray:
    """Ellis (2007) dynamic programming beat tracker. Returns frame indices."""
    period = (SR / HOP) * 60.0 / bpm
    n = len(env)
    if n < 2 * period:
        return np.array([], dtype=int)
    score = env.astype(np.float64).copy()
    back = -np.ones(n, dtype=int)
    lo, hi = round(period / 2), round(2 * period)
    offs = np.arange(lo, hi + 1)
    penalty = -tightness * np.log(offs / period) ** 2
    for t in range(hi, n):
        prev = score[t - offs] + penalty
        k = int(np.argmax(prev))
        score[t] = env[t] + prev[k]
        back[t] = t - offs[k]
    # End on the best-scoring frame in the last beat period.
    tail = max(hi, n - int(period))
    t = tail + int(np.argmax(score[tail:]))
    beats = []
    while t >= 0:
        beats.append(t)
        t = back[t]
    return np.array(beats[::-1], dtype=int)


def music_start(y: np.ndarray, beats_s: list[float]) -> float:
    """First beat once the music has got going (skips a quiet intro)."""
    win = SR // 2
    n = len(y) // win
    if n < 4 or not beats_s:
        return 0.0
    rms = np.sqrt((y[: n * win].reshape(n, win) ** 2).mean(axis=1))
    loud = rms > 0.4 * np.median(rms[rms > np.percentile(rms, 25)])
    first = int(np.argmax(loud)) * 0.5 if loud.any() else 0.0
    if first > 0.25 * len(y) / SR:  # never skip most of the track
        return 0.0
    return float(next((b for b in beats_s if b >= first - 0.05), 0.0))


def analyse(src: str) -> TrackInfo:
    y = decode(src)
    env = onset_envelope(y)
    bpm = estimate_tempo(env)
    frames = track_beats(env, bpm)
    beats = [round(float(f) * HOP / SR, 3) for f in frames]
    full = _duration(src) or len(y) / SR
    return TrackInfo(duration_s=round(full, 2), bpm=bpm, beats=beats[:5000], start_s=round(music_start(y, beats), 2))


def _duration(src: str) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src],
                         capture_output=True, text=True, check=False).stdout
    try:
        return float(out.strip())
    except ValueError:
        return 0.0


# ── Beat sync ──────────────────────────────────────────────────────────────


def snap_durations(durs: list[float], max_durs: list[float], locked: list[bool], beats: list[float]) -> list[float]:
    """New shot lengths with each cut moved to the nearest beat it can reach.
    `beats` are relative to where the music starts in the reel. Pure."""
    if not durs or len(beats) < 2:
        return list(durs)
    b = np.asarray(sorted(beats), dtype=float)
    out, t = [], 0.0
    for i, d in enumerate(durs):
        if locked[i]:
            out.append(d)
            t += d
            continue
        lo = t + max(MIN_SHOT_S, d * (1 - MAX_CHANGE))
        hi = t + max(lo - t, min(max_durs[i], d * (1 + MAX_CHANGE)))
        ideal = t + d
        cand = b[(b >= lo - 1e-6) & (b <= hi + 1e-6)]
        end = float(cand[np.argmin(np.abs(cand - ideal))]) if len(cand) else ideal
        out.append(round(end - t, 3))
        t = end
    return out


def fit_shots_to_beats(shots: list, beats: list[float], locked: list[bool]) -> list:
    """Apply snap_durations to render.Shot objects (moves each shot's end)."""
    durs = [s.duration for s in shots]
    maxes = [s.duration + max(0.0, s.tail_s) for s in shots]
    new = snap_durations(durs, maxes, locked, beats)
    out = []
    for s, d in zip(shots, new, strict=True):
        delta = d - s.duration
        out.append(replace(s, end_s=s.start_s + d, tail_s=max(0.0, s.tail_s - delta)) if abs(delta) > 1e-3 else s)
    return out


# ── Mix ────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class MusicBed:
    src: str            # path or signed URL
    start_s: float = 0.0
    volume: float = 0.8


def mix_graph(bed: MusicBed, reel_dur: float) -> str:
    """filter_complex for input 0 = the joined reel, input 1 = the music
    (looped). Ducks the music whenever the footage has sound, then levels
    everything for social (-14 LUFS). Output label [aout]."""
    fade_out = min(1.5, max(0.3, reel_dur * 0.15))
    return (
        f"[1:a]atrim=start={bed.start_s:.3f}:duration={reel_dur:.3f},asetpts=PTS-STARTPTS,"
        f"aformat=sample_rates=48000:channel_layouts=stereo,"
        f"afade=t=in:d=0.25,afade=t=out:st={max(0.0, reel_dur - fade_out):.3f}:d={fade_out:.3f},"
        f"volume={bed.volume:.2f}[m];"
        "[0:a]aformat=sample_rates=48000:channel_layouts=stereo,asplit=2[nat][sc];"
        "[m][sc]sidechaincompress=threshold=0.03:ratio=8:attack=15:release=400[md];"
        "[nat][md]amix=inputs=2:normalize=0:duration=first,loudnorm=I=-14:TP=-1.5:LRA=11[aout]"
    )
