import json
import subprocess
import sys
from pathlib import Path

import pytest

from arenabots import registry
from arenabots.export_envs import export
from dummy_env import DummyEnv

REPO = Path(__file__).resolve().parents[3]


def test_export_writes_envs_and_viewer(tmp_path):
    env = DummyEnv()
    registry.register(env)
    doc = export(tmp_path)
    assert json.loads((tmp_path / "envs.json").read_text(encoding="utf-8")) == doc
    entry = next(e for e in doc["envs"] if e["name"] == "dummy")
    assert entry["house_bots"] == sorted(env.house_bots)
    assert entry["viewer"] == "/viewer/dummy/index.html"
    assert entry["guide_md"] is None
    assert entry["title"] == "dummy"
    assert entry["config"]["steps"] == 20
    viewer = tmp_path / "public" / "viewer" / "dummy"
    assert (viewer / "index.html").is_file()
    assert (viewer / "player.js").is_file()
    assert (viewer / "scene.js").exists() == (env.viewer_scene is not None)


def test_committed_site_export_is_fresh(tmp_path):
    committed = REPO / "site" / "envs.json"
    if not committed.is_file():
        pytest.skip("site/envs.json not committed")
    # subprocess: environments registered in-process by other tests must not leak in
    subprocess.run([sys.executable, "-m", "arenabots.export_envs", str(tmp_path)], check=True)
    assert (tmp_path / "envs.json").read_bytes() == committed.read_bytes()
