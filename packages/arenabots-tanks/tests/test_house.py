"""House bots: the heuristic beats random, fits the time budget, and its mirror is decisive.

Each 20-match series runs real bot subprocesses (~1-2 s per match), so the series are
module-scoped fixtures shared by the tests and marked slow (they still run by default).
"""
import importlib.util

import pytest

from arenabots.referee import run_series
from arenabots_tanks import ENV

SEEDS = list(range(20))
HOUSE_BUDGET_S = ENV.config.match_budget_s / 2  # house bots leave half the budget unused


def _health_diff(o):
    h = o.result.stats.get("health", [0.0, 0.0])
    return abs(h[0] - h[1])


@pytest.fixture(scope="module")
def vs_random():
    hb = ENV.house_bots
    return run_series(ENV, (hb["heuristic"], hb["random"]), SEEDS, out_dir=None,
                      names=("heuristic", "random"))


@pytest.fixture(scope="module")
def mirror():
    hb = ENV.house_bots
    return run_series(ENV, (hb["heuristic"], hb["heuristic"]), SEEDS, out_dir=None,
                      names=("heuristic A", "heuristic B"))


def test_house_bots_exist():
    assert set(ENV.house_bots) == {"random", "heuristic"}
    for d in ENV.house_bots.values():
        assert (d / "agent.py").is_file()


def test_house_bots_import_only_allowed_modules():
    import ast
    allowed = {"math", "random", "numpy", "collections"}
    for d in ENV.house_bots.values():
        tree = ast.parse((d / "agent.py").read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or ""]
            else:
                continue
            for n in names:
                assert n.split(".")[0] in allowed, f"{d.name} imports {n}"


@pytest.mark.slow
def test_heuristic_beats_random(vs_random):
    wins = sum(o.result.winner == 0 for o in vs_random)
    assert not any(any(o.forfeits) for o in vs_random)
    assert wins >= 16, [(o.seed, o.result.winner, o.result.reason) for o in vs_random]


@pytest.mark.slow
def test_house_bots_fit_budget(vs_random, mirror):
    """Every match, each house bot uses at most half the per-match budget and never times out.
    bot_time_s runs from a request being written to its reply arriving, so it is the bot's
    own latency (pipe round trip + host + compute), the same for both sides."""
    for o in vs_random + mirror:
        assert o.timeouts == (0, 0), (o.seed, o.timeouts)
        assert max(o.bot_time_s) <= HOUSE_BUDGET_S, (o.seed, o.bot_time_s)


@pytest.mark.slow
def test_identical_bots_are_charged_alike(mirror):
    """The mirror series pits a bot against itself: neither side may be charged more."""
    means = [sum(o.bot_time_s[i] for o in mirror) / len(mirror) for i in (0, 1)]
    assert abs(means[0] - means[1]) <= 0.05, means


def _load_agent(name, side):
    spec = importlib.util.spec_from_file_location(f"house_{name}_{side}",
                                                  ENV.house_bots[name] / "agent.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    agent = mod.Agent()
    agent.reset({"side": side, "env": ENV.name, "env_version": ENV.version,
                 "config": {}, "action_size": ENV.action_size})
    return agent


def test_house_bots_compute_is_tiny():
    """In-process, a full 60 s match of act() calls costs each house bot well under
    a tenth of its 1.2 s budget (the rest is left for the pipe)."""
    import time
    from arenabots_tanks.game import TanksMatch
    bots = [_load_agent("heuristic", 0), _load_agent("random", 1)]
    m = TanksMatch(seed=5)
    spent = [0.0, 0.0]
    for _ in range(ENV.config.steps):  # keep stepping past a KO: time the whole budget
        acts = []
        for s in (0, 1):
            obs = m.observe(s)
            t0 = time.perf_counter()
            acts.append(bots[s].act(obs))
            spent[s] += time.perf_counter() - t0
        m.step(acts)
    assert max(spent) <= 0.1 * ENV.config.match_budget_s, spent


@pytest.mark.slow
def test_heuristic_mirror_is_decisive(mirror):
    assert not any(any(o.forfeits) for o in mirror)
    decisive = [o for o in mirror if o.result.reason == "ko" or _health_diff(o) >= 20]
    assert len(decisive) >= 0.6 * len(mirror), [
        (o.seed, o.result.reason, o.result.stats.get("health")) for o in mirror]


def test_heuristic_constants_match_params():
    """The heuristic bot cannot import the env, so it copies some constants: keep them in sync."""
    import math
    from arenabots_tanks import params as P
    from arenabots_tanks.arena import generate_layout

    spec = importlib.util.spec_from_file_location("house_heuristic_consts",
                                                  ENV.house_bots["heuristic"] / "agent.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert mod.DT == pytest.approx(1.0 / P.CONTROL_HZ)
    assert mod.MUZZLE_SPEED == pytest.approx(P.MUZZLE_SPEED)
    assert mod.TURRET_MAX_RATE == pytest.approx(P.TURRET_MAX_RATE)
    assert mod.LIDAR_RAYS == P.LIDAR_RAYS
    assert mod.SENSOR_DELAY_S == pytest.approx(P.SENSOR_DELAY_STEPS / P.CONTROL_HZ)
    for seed in (0, 1, 2):
        (ax, ay, _), (bx, by, _) = generate_layout(seed).spawns
        assert mod.SPAWN_GAP == pytest.approx(math.dist((ax, ay), (bx, by)), abs=0.01)
