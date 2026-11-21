import gzip
import json

import pytest

from arenabots.contract import MatchResult
from arenabots.replay import read_replay, write_replay


def test_roundtrip_rounds_floats(tmp_path):
    p = tmp_path / "r.json.gz"
    res = MatchResult(0, "ko", {"hp": [10.0, 0.0]})
    write_replay(p, {"layout": [1, 2]}, [{"x": 1.23456}], res, {"seed": 7})
    assert p.read_bytes()[:2] == b"\x1f\x8b"
    doc = read_replay(p)
    assert doc["format"] == "arenabots.replay/1"
    assert doc["frames"] == [{"x": 1.235}]
    assert doc["header"] == {"layout": [1, 2]}
    assert doc["meta"] == {"seed": 7}
    assert doc["result"] == {"winner": 0, "reason": "ko", "stats": {"hp": [10.0, 0.0]}}


def test_unknown_format_rejected(tmp_path):
    p = tmp_path / "bad.gz"
    with gzip.open(p, "wb") as f:
        f.write(json.dumps({"format": "other"}).encode())
    with pytest.raises(ValueError):
        read_replay(p)
