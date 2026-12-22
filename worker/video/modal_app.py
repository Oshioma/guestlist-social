"""Modal deployment for the Guestlist Social video worker.

Deploy:   modal deploy modal_app.py
Secret:   modal secret create guestlist-video \
            SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... VIDEO_WORKER_SECRET=... \
            GEMINI_API_KEY=... ANTHROPIC_API_KEY=...

The `dispatch` web endpoint is what Supabase cron (video-dispatch, every
minute) and the app call. It only starts a runner; runners claim work from the
database queue, so extra pokes are harmless.
"""

import hmac
import os

import modal
from fastapi import Header, HTTPException  # pip install modal fastapi (deploy machine)

app = modal.App("guestlist-video")

base = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("ffmpeg", "fonts-dejavu-core", "curl")
    # Face model for reframing (optional: without it, framing uses saliency).
    .run_commands(
        "mkdir -p /opt/models && curl -fsSL -o /opt/models/face_yunet.onnx "
        "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/"
        "face_detection_yunet_2023mar.onnx || true"
    )
    .pip_install(
        "requests==2.34.2",
        "fastapi[standard]==0.115.6",
        "numpy==2.5.3",
        "opencv-python-headless==5.1.0.95",
        "scenedetect==0.7.4",
        "anthropic==2.18.0",
        "faster-whisper==1.2.1",
    )
    # Brand fonts (open licence, Google Fonts) for on-screen text, captions and end cards.
    .env({"VIDEO_FONTS_DIR": "/opt/fonts"})
    .run_commands(
        "mkdir -p /opt/fonts && cp /usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf /opt/fonts/ && cd /opt/fonts"
        " && for f in poppins/Poppins-Bold.ttf anton/Anton-Regular.ttf bebasneue/BebasNeue-Regular.ttf"
        " archivoblack/ArchivoBlack-Regular.ttf dmserifdisplay/DMSerifDisplay-Regular.ttf; do"
        " curl -fsSL -O https://raw.githubusercontent.com/google/fonts/main/ofl/$f; done"
    )
    # Text styling: every font in each weight it offers (<key>-<weight>.ttf),
    # drawn with Pillow; variable fonts are cut into fixed weights.
    .pip_install("pillow>=11,<14", "fonttools>=4.50,<5")
    .add_local_file("fonts_setup.py", "/root/fonts_setup.py", copy=True)
    .run_commands("python /root/fonts_setup.py /opt/fonts")
    # Speech-to-text model for captions, baked into the image (no download per run).
    .env({"HF_HOME": "/opt/hf", "VIDEO_WHISPER_MODEL": "small"})
    .run_commands(
        "python -c \"from faster_whisper import WhisperModel; WhisperModel('small', device='cpu', compute_type='int8')\""
    )
)
image = base.add_local_python_source("gl_video")

# Background cut-outs: BiRefNet (MIT) on a GPU, weights baked into the image.
# Keep the model name in step with gl_video.background.MODEL_ID.
matte_image = (
    base.pip_install(
        "torch==2.5.1",
        "torchvision==0.20.1",
        "transformers==4.46.3",
        "timm==1.0.12",
        "kornia==0.7.4",
        "einops==0.8.0",
    )
    .run_commands(
        "python -c \"from transformers import AutoModelForImageSegmentation as M; "
        "M.from_pretrained('ZhengPeng7/BiRefNet', trust_remote_code=True)\""
    )
    .add_local_python_source("gl_video")
)

secret = modal.Secret.from_name("guestlist-video")


@app.function(image=image, secrets=[secret], cpu=4.0, memory=8192, timeout=3600, max_containers=6)
def run_jobs() -> int:
    import logging

    from gl_video.jobs import drain
    from gl_video.supa import Supa

    logging.basicConfig(level=logging.INFO)
    return drain(Supa())


@app.cls(image=matte_image, secrets=[secret], gpu="L4", timeout=1200, scaledown_window=120, max_containers=2)
class Matter:
    """Cuts the subject out of one shot (called by the "matte" job and by
    renders, see gl_video.background). Uploads the cut-out to video-derived."""

    @modal.enter()
    def load(self) -> None:
        from gl_video.background import load_model

        self.predict = load_model("cuda")

    @modal.method()
    def matte(self, src: str, start_s: float, dur_s: float, rotation: int, src_w: int, src_h: int,
              dest: str) -> dict:
        import tempfile
        import time

        from gl_video.background import DERIVED, compute_matte
        from gl_video.supa import Supa

        t0 = time.monotonic()
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "matte.mp4")
            frames = compute_matte(src, start_s, dur_s, rotation, src_w, src_h, out, self.predict, batch=4)
            Supa().upload_file(DERIVED, dest, out, "video/mp4")
        return {"frames": frames, "seconds": round(time.monotonic() - t0, 2)}


@app.function(image=image, secrets=[secret])
@modal.fastapi_endpoint(method="POST")
def dispatch(authorization: str | None = Header(default=None)):
    expected = os.environ.get("VIDEO_WORKER_SECRET", "")
    got = (authorization or "").removeprefix("Bearer ").strip()
    if not expected or not hmac.compare_digest(got, expected):
        raise HTTPException(status_code=401, detail="unauthorised")
    run_jobs.spawn()
    return {"ok": True}
