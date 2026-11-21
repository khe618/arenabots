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


def test_numpy_values_become_plain_python(tmp_path):
    import numpy as np

    p = tmp_path / "np.json.gz"
    frames = [{"a": np.float32(1.5), "b": np.arange(3), "c": np.array([0.12345, 1.0]), "d": np.int64(4)}]
    write_replay(p, {"n": np.int32(2)}, frames, MatchResult(None, "draw", {}), {"seed": np.int64(9)})
    doc = read_replay(p)
    assert doc["frames"] == [{"a": 1.5, "b": [0, 1, 2], "c": [0.123, 1.0], "d": 4}]
    assert doc["header"] == {"n": 2}
    assert doc["meta"] == {"seed": 9}


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -float("inf")])
def test_non_finite_rejected_with_clear_error(tmp_path, bad):
    p = tmp_path / "nan.json.gz"
    with pytest.raises(ValueError, match="NaN or infinity"):
        write_replay(p, {}, [{"x": bad}], MatchResult(None, "draw", {}), {})
    assert not p.exists()


def test_identical_replays_are_byte_identical(tmp_path):
    a, b = tmp_path / "a.json.gz", tmp_path / "sub" / "b.json.gz"
    args = ({"h": 1}, [{"x": 1.0}], MatchResult(0, "ko", {}), {"seed": 1})
    write_replay(a, *args)
    write_replay(b, *args)
    assert a.read_bytes() == b.read_bytes()
