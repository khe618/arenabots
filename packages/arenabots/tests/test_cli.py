import json
import subprocess
import sys
from pathlib import Path

import pytest


def cli(*args, cwd=None):
    p = subprocess.run([sys.executable, "-m", "arenabots.cli", *args], capture_output=True,
                       text=True, cwd=cwd, timeout=300)
    return p


def js(p):
    return json.loads(p.stdout)  # stdout must be exactly one JSON object


def test_envs(tmp_path):
    p = cli("envs", "--json")
    assert p.returncode == 0
    assert "tanks" in [e["name"] for e in js(p)["envs"]]


def test_new_refuses_nonempty_and_unknown_template(tmp_path):
    d = tmp_path / "b"
    d.mkdir()
    (d / "x").write_text("1")
    p = cli("new", str(d), "--env", "tanks", "--json")
    assert p.returncode == 1 and js(p)["ok"] is False
    p = cli("new", str(tmp_path / "c"), "--env", "tanks", "--template", "nope", "--json")
    assert p.returncode == 1 and "nope" in js(p)["error"]
    assert not (tmp_path / "c").exists()


def test_new_missing_template_dir_fails_cleanly(tmp_path):
    p = cli("new", str(tmp_path / "c"), "--env", "tanks", "--template", "ppo", "--json")
    if (p.returncode == 0):
        pytest.skip("ppo template exists now")
    assert p.returncode == 1 and js(p)["ok"] is False


def test_new_then_check(tmp_path):
    d = tmp_path / "bot"
    p = cli("new", str(d), "--env", "tanks", "--json")
    assert p.returncode == 0, p.stderr
    assert (d / "agent.py").is_file()
    p = cli("check", str(d), "--env", "tanks", "--json")
    out = js(p)
    assert p.returncode == 0, out
    assert out["ok"] is True and out["problems"] == []
    assert out["bot_time_s"] < 1.2 * 0.8 and 0 <= out["budget_fraction"] <= 0.8


def test_check_torch_fails(tmp_path):
    (tmp_path / "agent.py").write_text(
        "import torch\nclass Agent:\n    def reset(self, i): pass\n    def act(self, o): return [0, 0, 0, 0]\n")
    p = cli("check", str(tmp_path), "--env", "tanks", "--json")
    out = js(p)
    assert p.returncode == 1 and out["ok"] is False
    assert any("torch" in x for x in out["problems"])


def test_run_json(tmp_path):
    out_dir = tmp_path / "out"
    p = cli("run", "house:heuristic", "house:random", "--env", "tanks", "--seeds", "2",
            "--out", str(out_dir), "--json")
    assert p.returncode == 0, p.stderr
    out = js(p)
    assert len(out["matches"]) == 2
    for m in out["matches"]:
        assert m["reason"] and "health" in m
        assert Path(m["replay"]).is_file()
    assert set(out["score"]) >= {"wins", "draws", "losses"}


def test_run_bad_ref(tmp_path):
    p = cli("run", "house:nope", "house:random", "--env", "tanks", "--out", str(tmp_path), "--json")
    assert p.returncode == 1 and js(p)["ok"] is False


def test_eval_json(tmp_path):
    p = cli("eval", "house:random", "--env", "tanks", "--seeds", "1", "--json")
    assert p.returncode == 0, p.stderr
    out = js(p)
    assert set(out["results"]) == {"random", "heuristic"}
    assert set(out["results"]["random"]) >= {"wins", "draws", "losses"}


def test_usage_error():
    assert cli("run").returncode == 2
