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


def test_unexpected_exception_is_json(monkeypatch, capsys):
    from arenabots import cli as cli_mod

    def boom(args):
        raise RuntimeError("kaboom")

    monkeypatch.setattr(cli_mod, "cmd_envs", boom)
    with pytest.raises(SystemExit) as e:
        cli_mod.main(["envs", "--json"])
    assert e.value.code == 1
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is False and "kaboom" in out["error"]


def _get(url):
    import urllib.error
    import urllib.request
    try:
        with urllib.request.urlopen(url, timeout=10) as r:
            return r.status, r.headers.get("Content-Type", ""), r.read()
    except urllib.error.HTTPError as e:
        return e.code, "", b""


def _view(replay, *extra):
    p = subprocess.Popen([sys.executable, "-m", "arenabots.cli", "view", str(replay), "--no-open",
                          "--port", "0", "--json", *extra], stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True)
    line = p.stdout.readline()
    return p, json.loads(line)


def _replay(tmp_path, env="tanks", frames=()):
    from arenabots.contract import MatchResult
    from arenabots.replay import write_replay
    path = tmp_path / "r.json.gz"
    write_replay(path, {"arena": [8, 8]}, list(frames), MatchResult(1, "forfeit", {}),
                 {"env": env, "names": ["a", "b"], "seed": 3})
    return path


def test_view_serves_replay(tmp_path):
    path = _replay(tmp_path, frames=[{"t": 0.05, "x": 1}])
    p, out = _view(path)
    try:
        assert out["ok"] is True and out["url"].startswith("http://127.0.0.1:")
        base = out["url"].rstrip("/")
        st, ct, body = _get(base + "/")
        assert st == 200 and "text/html" in ct and b"player.js" in body
        st, ct, body = _get(base + "/replay")
        assert st == 200 and json.loads(body)["frames"] == [{"t": 0.05, "x": 1}]
        st, ct, body = _get(base + "/scene.js")
        assert st == 200 and "javascript" in ct and b"createScene" in body
        for f in ("/player.js", "/timeline.js", "/fit.js", "/vendor/three.module.min.js"):
            st, ct, _ = _get(base + f)
            assert st == 200 and "javascript" in ct, f
        st, ct, _ = _get(base + "/style.css")
        assert st == 200 and "text/css" in ct
        # nothing outside the allow-list
        for bad in ("/../cli.py", "/%2e%2e/cli.py", "/cli.py", "/viewer/", "/..%5Ccli.py", "//etc/passwd"):
            assert _get(base + bad)[0] == 404, bad
    finally:
        p.terminate()
        p.wait(timeout=10)


def test_view_unknown_env_still_serves_result(tmp_path):
    p, out = _view(_replay(tmp_path, env="nope"))
    try:
        assert out["ok"] is True and out["scene"] is False
        base = out["url"].rstrip("/")
        assert _get(base + "/replay")[0] == 200
        assert _get(base + "/scene.js")[0] == 404
    finally:
        p.terminate()
        p.wait(timeout=10)


def test_view_bad_file(tmp_path):
    bad = tmp_path / "x.json.gz"
    bad.write_bytes(b"not gzip")
    p = cli("view", str(bad), "--no-open", "--json")
    assert p.returncode == 1 and js(p)["ok"] is False
    p = cli("view", str(tmp_path / "missing.json.gz"), "--no-open", "--json")
    assert p.returncode == 1 and js(p)["ok"] is False


def test_seed_start_and_eval_house_filter(tmp_path):
    p = cli("run", "house:random", "house:random", "--env", "tanks", "--seeds", "2",
            "--seed-start", "5", "--out", str(tmp_path / "o"), "--json")
    assert p.returncode == 0, p.stderr
    assert js(p)["seeds"] == [5, 6]
    p = cli("eval", "house:random", "--env", "tanks", "--seeds", "1", "--seed-start", "3",
            "--house", "heuristic", "--json")
    assert p.returncode == 0, p.stderr
    out = js(p)
    assert out["seeds"] == [3] and set(out["results"]) == {"heuristic"}
    p = cli("eval", "house:random", "--env", "tanks", "--seeds", "1", "--house", "nope", "--json")
    assert p.returncode == 1 and "nope" in js(p)["error"]
