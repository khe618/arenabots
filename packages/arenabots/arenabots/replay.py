"""Replay files: gzip-compressed JSON."""
from __future__ import annotations

import gzip
import json
from pathlib import Path

from .contract import MatchResult

FORMAT = "arenabots.replay/1"
DECIMALS = 3


def _round(x):
    if isinstance(x, float):
        return round(x, DECIMALS)
    if isinstance(x, dict):
        return {k: _round(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [_round(v) for v in x]
    return x


def write_replay(path, header: dict, frames: list[dict], result: MatchResult, meta: dict) -> None:
    doc = {
        "format": FORMAT,
        "meta": _round(meta),
        "header": _round(header),
        "frames": _round(frames),
        "result": _round(result.to_dict()),
    }
    data = json.dumps(doc, separators=(",", ":")).encode()
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(path, "wb") as f:
        f.write(data)


def read_replay(path) -> dict:
    with gzip.open(path, "rb") as f:
        doc = json.loads(f.read())
    if doc.get("format") != FORMAT:
        raise ValueError(f"unsupported replay format {doc.get('format')!r}, expected {FORMAT!r}")
    return doc
