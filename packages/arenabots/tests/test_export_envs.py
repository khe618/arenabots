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
    fresh = json.loads((tmp_path / "envs.json").read_text(encoding="utf-8"))
    assert fresh == json.loads(committed.read_text(encoding="utf-8"))


def test_crlf_guide_exports_lf_only(tmp_path):
    guide = tmp_path / "GUIDE.md"
    guide.write_bytes(b"# Dummy guide\r\n\r\nbody\r\n")

    class GuideEnv(DummyEnv):
        name = "dummyguide"
    GuideEnv.guide = guide
    registry.register(GuideEnv())
    out = tmp_path / "site"
    doc = export(out)
    entry = next(e for e in doc["envs"] if e["name"] == "dummyguide")
    assert entry["guide_md"] == "# Dummy guide\n\nbody\n"
    assert entry["title"] == "Dummy"
    assert "\r" not in (out / "envs.json").read_text(encoding="utf-8")
