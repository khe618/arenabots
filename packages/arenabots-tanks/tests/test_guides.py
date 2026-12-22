"""The agent guides exist, are served by `arenabots guide`, and quote the real numbers."""
import json
import math
import re
import subprocess
import sys

from arenabots_tanks import ENV
from arenabots_tanks import params as P


def _cli(*args):
    return subprocess.run([sys.executable, "-m", "arenabots.cli", *args],
                          capture_output=True, text=True, encoding="utf-8", timeout=60)


def _guide() -> str:
    return ENV.guide.read_text(encoding="utf-8")


def test_guide_numbers_match_params():
    g = _guide()
    cfg = ENV.config
    match_s = cfg.steps / cfg.control_hz
    expected = [
        f"{match_s:g} s",                                  # 60 s
        f"{cfg.control_hz} Hz",                            # 20 Hz
        f"{cfg.steps} steps",                              # 1200 steps
        f"{cfg.step_budget_s * 1000:g} ms",                # 1 ms
        f"{cfg.match_budget_s:g} s",                       # 1.2 s
        f"{cfg.step_hard_limit_s * 1000:g} ms",            # 50 ms
        f"{math.degrees(P.CONE_HALF_ANGLE):g} degrees",    # 30 degrees
        f"{P.LIDAR_RAYS} lidar rays",                      # 16 lidar rays
        f"{P.HEALTH_MAX:g} health",                        # 100 health
        f"{P.DAMAGE:g} damage",                            # 10 damage
        f"starts with {P.AMMO_MAX:g} ammo",                # starts with 100 ammo
        f"costs {P.AMMO_PER_SHOT:g} ammo",                 # costs 25 ammo
        f"refills {P.AMMO_REGEN_PER_S:g} per second",      # refills 20 per second
        f"{P.ARENA_SIZE:g} x {P.ARENA_SIZE:g} m",          # 8 x 8 m
        f"{P.LIDAR_MAX:g} m",                              # 6 m
        f"{P.SENSOR_DELAY_STEPS} steps late",              # 2 steps late
    ]
    missing = [s for s in expected if s not in g]
    assert not missing, f"GUIDE.md does not mention: {missing}"


def test_guide_observation_indices_match_flatten():
    from arenabots_tanks.gym_env import OBS_SIZE, _SLICES
    g = _guide()
    assert f"{OBS_SIZE} numbers" in g
    i = 0
    for key, n in _SLICES:
        assert re.search(rf"`{key}`.*\[{i}:{i + n}\]", g), f"GUIDE.md lacks `{key}` at [{i}:{i + n}]"
        i += n


def test_cli_guide_prints_quickstart_and_env_guide():
    r = _cli("guide")
    assert r.returncode == 0, r.stderr
    assert "arenabots new" in r.stdout and "arenabots check" in r.stdout
    r = _cli("guide", "--env", "tanks")
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == _guide().strip()
    r = _cli("guide", "--env", "tanks", "--json")
    doc = json.loads(r.stdout)
    assert doc["ok"] and doc["env"] == "tanks" and doc["text"].strip() == _guide().strip()
    r = _cli("guide", "--env", "nope", "--json")
    assert r.returncode == 1 and json.loads(r.stdout)["ok"] is False


def test_guides_are_ascii():
    """Windows consoles print the guides in a legacy code page: keep them ASCII."""
    from arenabots.cli import QUICKSTART
    for path in (ENV.guide, QUICKSTART):
        bad = [c for c in path.read_text(encoding="utf-8") if ord(c) > 127]
        assert not bad, f"{path.name} has non-ASCII characters: {sorted(set(bad))}"
