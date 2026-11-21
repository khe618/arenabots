"""Replay files: gzip-compressed JSON."""
from __future__ import annotations

import gzip
import json
from pathlib import Path

import numpy as np

from .contract import MatchResult

FORMAT = "arenabots.replay/1"
DECIMALS = 3


def _round(x):
    if isinstance(x, np.generic):
        x = x.item()
    elif isinstance(x, np.ndarray):
        x = x.tolist()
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
    try:
        data = json.dumps(doc, separators=(",", ":"), allow_nan=False).encode()
    except ValueError as e:
        raise ValueError(
            "replay contains NaN or infinity, which browser JSON.parse rejects; "
            "sanitise the environment's frame()/header() output"
        ) from e
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    # mtime=0 and no filename: identical replays are byte-identical
    Path(path).write_bytes(gzip.compress(data, mtime=0))


def read_replay(path) -> dict:
    with gzip.open(path, "rb") as f:
        doc = json.loads(f.read())
    if doc.get("format") != FORMAT:
        raise ValueError(f"unsupported replay format {doc.get('format')!r}, expected {FORMAT!r}")
    return doc
