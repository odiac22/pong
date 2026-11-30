"""Best-effort disk copy of an already-public service response.

The main and legacy renderers can start in the same instant. They used to share
one temporary file name for the picker-inventory snapshot, so one of them failed
the rename with WinError 32 and the whole service aborted at startup
("Application startup failed") -- and no playback route can swap while the
renderer is down. The snapshot is only a convenience for the control plane:
a per-writer temporary name removes the collision, and a failed write must
never stop the renderer.
"""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any


def persist_public_snapshot(cache_path: Path, payload: dict[str, Any]) -> bool:
    cache_path = Path(cache_path)
    temporary = cache_path.with_name(
        f"{cache_path.stem}.{os.getpid()}.{threading.get_ident()}.tmp"
    )
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        temporary.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
        temporary.replace(cache_path)
        return True
    except OSError as exc:
        print(f"[pong-swap] public snapshot not persisted ({cache_path.name}): {exc}", flush=True)
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
        return False
