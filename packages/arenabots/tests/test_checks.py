from arenabots.checks import static_check

GOOD = "class Agent:\n    def reset(self, info):\n        pass\n    def act(self, obs):\n        return [0.0]\n"


def mk(tmp_path, agent=GOOD, **extra):
    if agent is not None:
        (tmp_path / "agent.py").write_text(agent)
    for k, v in extra.items():
        (tmp_path / k).write_text(v)
    return tmp_path


def test_good(tmp_path):
    assert static_check(mk(tmp_path, "import math, numpy, onnxruntime\nfrom __future__ import annotations\n" .replace("from __future__ import annotations\n", "") + GOOD)) == []


def test_missing_agent(tmp_path):
    assert any("agent.py" in p for p in static_check(mk(tmp_path, agent=None)))


def test_no_agent_class(tmp_path):
    assert any("Agent" in p for p in static_check(mk(tmp_path, "def act(o): pass\n")))


def test_missing_method(tmp_path):
    assert any("act" in p for p in static_check(mk(tmp_path, "class Agent:\n    def reset(self, i): pass\n")))


def test_torch_flagged(tmp_path):
    ps = static_check(mk(tmp_path, "import torch\n" + GOOD))
    assert any("torch" in p for p in ps)


def test_local_and_relative_allowed(tmp_path):
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "__init__.py").write_text("from . import x\n")
    (tmp_path / "pkg" / "x.py").write_text("")
    assert static_check(mk(tmp_path, "from mylib import x\nimport pkg\n" + GOOD, **{"mylib.py": "x = 1\n"})) == []


def test_oversize(tmp_path):
    mk(tmp_path)
    (tmp_path / "w.bin").write_bytes(b"0" * (21 * 1024 * 1024))
    assert any("MB" in p for p in static_check(tmp_path))


def test_parse_error_reported(tmp_path):
    ps = static_check(mk(tmp_path, GOOD, **{"bad.py": "def (:\n"}))
    assert any("bad.py" in p for p in ps)


def test_pycache_skipped(tmp_path):
    mk(tmp_path)
    (tmp_path / "__pycache__").mkdir()
    (tmp_path / "__pycache__" / "z.py").write_text("import torch\n")
    assert static_check(tmp_path) == []


def test_oversize_counts_skipped_dirs(tmp_path):
    # the size cap counts every file; .venv etc. are skipped only for the import scan
    mk(tmp_path)
    (tmp_path / ".venv").mkdir()
    (tmp_path / ".venv" / "w.bin").write_bytes(b"0" * (21 * 1024 * 1024))
    (tmp_path / ".venv" / "x.py").write_text("import torch\n")
    ps = static_check(tmp_path)
    assert any("MB" in p for p in ps)
    assert not any("torch" in p for p in ps)


def test_run_check_matches_cli():
    import json
    import subprocess
    import sys
    from pathlib import Path

    from arenabots.checks import run_check

    from dummy_env import DummyEnv

    bots = Path(__file__).parent / "bots"

    class CheckEnv(DummyEnv):
        house_bots = {"random": bots / "good"}

    res = run_check(CheckEnv(), bots / "good")
    assert res["ok"] is True and res["problems"] == []
    p = subprocess.run([sys.executable, "-m", "arenabots.cli", "check", str(bots / "good"),
                        "--env", "tanks", "--json"], capture_output=True, text=True, timeout=300)
    assert set(json.loads(p.stdout)) == set(res) | {"env", "bot"}
