"""What each job used, for the running-costs page.

AI calls report their token counts here as they happen (from any thread);
the job runner takes the totals when a job ends and saves one
`video_usage` row with them and the job's processing time. The page prices
the rows with the editable rates in `video_cost_rates`.

One job runs at a time per container (see jobs.drain), so a process-wide
tally reset per job is enough.
"""

from __future__ import annotations

import logging
import threading

log = logging.getLogger("gl_video")

# The Modal function's size (modal_app.run_jobs): processing time is
# billed per core and per GiB of memory.
CPU_CORES = 4.0
MEMORY_GIB = 8.0

_lock = threading.Lock()
_tally: dict[tuple[str, str], dict[str, int]] = {}

FIELDS = ("requests", "input_tokens", "output_tokens", "cache_read_tokens", "web_searches")


def record(provider: str, model: str, *, input_tokens: int = 0, output_tokens: int = 0,
           cache_read_tokens: int = 0, web_searches: int = 0, requests: int = 1) -> None:
    """Count one AI call. Never raises: costs are bookkeeping, not work."""
    try:
        with _lock:
            row = _tally.setdefault((provider, model or "unknown"), dict.fromkeys(FIELDS, 0))
            row["requests"] += int(requests or 0)
            row["input_tokens"] += int(input_tokens or 0)
            row["output_tokens"] += int(output_tokens or 0)
            row["cache_read_tokens"] += int(cache_read_tokens or 0)
            row["web_searches"] += int(web_searches or 0)
    except Exception as err:  # noqa: BLE001
        log.warning("couldn't record AI usage: %s", err)


def record_claude(model: str, usage) -> None:
    """Count a Claude response from its `usage` object."""
    server = getattr(usage, "server_tool_use", None)
    record(
        "claude", model,
        # Cache writes are billed a little above input; counted as input here.
        input_tokens=(getattr(usage, "input_tokens", 0) or 0) + (getattr(usage, "cache_creation_input_tokens", 0) or 0),
        output_tokens=getattr(usage, "output_tokens", 0) or 0,
        cache_read_tokens=getattr(usage, "cache_read_input_tokens", 0) or 0,
        web_searches=(getattr(server, "web_search_requests", 0) or 0) if server is not None else 0,
    )


def take() -> list[dict]:
    """The calls counted since the last take(), then start again."""
    with _lock:
        rows = [{"provider": p, "model": m, **v} for (p, m), v in _tally.items()]
        _tally.clear()
    return rows


def save(supa, row: dict, seconds: float) -> None:
    """One usage row for a finished (or failed) job. Never raises."""
    try:
        supa.insert("video_usage", [{
            "job_id": row.get("id"),
            "kind": row.get("kind"),
            "project_id": row.get("project_id"),
            "compute_s": round(max(0.0, seconds), 2),
            "cpu_cores": CPU_CORES,
            "memory_gib": MEMORY_GIB,
            "ai": take(),
        }])
    except Exception as err:  # noqa: BLE001
        log.warning("couldn't save usage for job %s: %s", row.get("id"), err)
