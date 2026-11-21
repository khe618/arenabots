"""Tanks match rules: firing, heat, projectiles, damage and match end."""
import math
import time

import numpy as np
import pytest

from arenabots.contract import Match
from arenabots_tanks import params as P
from arenabots_tanks.arena import Layout
from arenabots_tanks.game import TanksMatch

OPEN = Layout(blocks=[], spawns=((-3.0, -2.0, 0.0), (3.0, 2.0, math.pi)))
NOOP = [0.0, 0.0, 0.0, 0.0]
FIRE = [0.0, 0.0, 0.0, 1.0]


def duel(blocks=(), dist=3.0):
    """Two tanks `dist` apart on the x axis, facing each other, at rest."""
    m = TanksMatch(seed=0, layout=Layout(blocks=list(blocks), spawns=OPEN.spawns))
    m.place(0, -dist / 2, 0.0, 0.0)
    m.place(1, dist / 2, 0.0, math.pi)
    return m


def run(m, actions, steps):
    for _ in range(steps):
        if m.done:
            break
        m.step(actions)


def chassis_xy(m, side):
    return np.array(m.data.body(f"tank{side}").xpos[:2])


def test_is_a_match():
    assert isinstance(TanksMatch(seed=1), Match)


def test_heat_limits_fire_rate():
    m = TanksMatch(seed=0, layout=OPEN)
    max_heat = 0.0
    for _ in range(60):  # 3 s
        m.step([FIRE, NOOP])
        max_heat = max(max_heat, m.heat[0])
    assert 5 <= m.stats[0]["shots"] <= 9
    assert max_heat <= P.HEAT_MAX
    assert m.stats[1]["shots"] == 0


def test_shot_hits_stationary_target():
    m = duel()
    m.step([FIRE, NOOP])
    run(m, [NOOP, NOOP], 20)  # 1 s
    assert m.health[1] == pytest.approx(90.0)
    assert m.health[0] == pytest.approx(100.0)
    assert m.stats[0]["hits"] == 1
    assert m.stats[0]["damage_dealt"] == pytest.approx(10.0)
    assert m.stats[0]["shots"] == 1


def test_hit_shoves_target():
    m = duel()
    before = chassis_xy(m, 1)
    m.step([FIRE, NOOP])
    run(m, [NOOP, NOOP], 20)
    moved = chassis_xy(m, 1) - before
    assert moved[0] > 0.01  # away from the shooter (shooter is at -x)


def test_recoil_pushes_shooter_back():
    m = duel()
    before = chassis_xy(m, 0)
    m.step([FIRE, NOOP])
    run(m, [NOOP, NOOP], 10)
    moved = chassis_xy(m, 0) - before
    assert moved[0] < -0.005  # backwards, away from where it fired


def test_cover_blocks_shot():
    m = duel(blocks=[(0.0, 0.0, 0.2, 0.4)])
    m.step([FIRE, NOOP])
    run(m, [NOOP, NOOP], 20)
    assert m.health == [100.0, 100.0]
    assert m.stats[0]["hits"] == 0


def test_events_and_frame_shape():
    m = duel()
    m.step([FIRE, NOOP])
    f = m.frame()
    assert [e["k"] for e in f["ev"]] == ["shot"]
    assert f["ev"][0]["s"] == 0
    assert len(f["proj"]) == 1 and f["proj"][0][0] == 0
    assert set(f["tanks"][0]) == {"x", "y", "yaw", "tur", "hp", "heat"}
    kinds = []
    for _ in range(20):
        m.step([NOOP, NOOP])
        kinds += [e["k"] for e in m.frame()["ev"]]
    assert kinds == ["hit"]
    assert m.frame()["proj"] == []


def test_miss_event_on_wall():
    m = duel()
    m.place(1, 3.5, 3.5, 0.0)  # out of the line of fire
    m.step([FIRE, NOOP])
    kinds = []
    for _ in range(30):
        m.step([NOOP, NOOP])
        kinds += [e["k"] for e in m.frame()["ev"]]
    assert kinds == ["miss"]


def test_ko_ends_match():
    m = duel()
    m._set_health(1, 10.0)  # test-only hook
    m.step([FIRE, NOOP])
    run(m, [NOOP, NOOP], 20)
    assert m.done
    r = m.result()
    assert (r.winner, r.reason) == (0, "ko")
    steps_at_ko = m.time_s
    m.step([NOOP, NOOP])  # stepping a finished match is a no-op
    assert m.time_s == steps_at_ko


def test_simultaneous_ko_is_draw():
    m = duel()
    m._set_health(0, 10.0)
    m._set_health(1, 10.0)
    m.step([FIRE, FIRE])
    run(m, [NOOP, NOOP], 20)
    assert m.done
    assert m.health[0] <= 0 and m.health[1] <= 0
    r = m.result()
    assert (r.winner, r.reason) == (None, "draw")


def test_time_out_equal_health_is_draw():
    m = TanksMatch(seed=2)
    run(m, [NOOP, NOOP], P.MATCH_STEPS + 5)
    assert m.done
    assert m.time_s == pytest.approx(P.MATCH_STEPS / P.CONTROL_HZ)
    r = m.result()
    assert (r.winner, r.reason) == (None, "time")
    assert r.to_dict()["stats"]["health"] == [100.0, 100.0]


def test_time_out_higher_health_wins():
    m = TanksMatch(seed=2)
    m._set_health(0, 50.0)
    run(m, [NOOP, NOOP], P.MATCH_STEPS)
    r = m.result()
    assert (r.winner, r.reason) == (1, "time")


def test_projectile_pool_exhaustion_is_safe():
    m = TanksMatch(seed=0, layout=OPEN)
    m.place(0, -3.5, -3.5, math.pi / 4)
    for _ in range(P.PROJECTILES_PER_TANK + 2):
        m.heat[0] = 0.0  # test-only: defeat heat and cooldown to empty the pool
        m._last_shot[0] = -1e9
        m.step([FIRE, NOOP])
    assert m.stats[0]["shots"] == P.PROJECTILES_PER_TANK
    assert len(m.frame()["proj"]) == P.PROJECTILES_PER_TANK


def test_bad_actions_do_not_crash():
    m = TanksMatch(seed=0, layout=OPEN)
    m.step([[float("nan")] * 4, [5.0, -5.0, 9.0, 1.0]])
    m.step([[1.0], []])
    assert all(np.isfinite(m.data.qpos))


def test_header_shape():
    m = TanksMatch(seed=5)
    h = m.header()
    assert h["arena"] == [P.ARENA_SIZE, P.ARENA_SIZE]
    assert len(h["blocks"]) == len(m.layout.blocks)
    assert len(h["spawns"]) == 2
    assert "projectile_radius" in h["params"]


def test_matches_do_not_share_state():
    a = duel()
    b = duel()
    a.step([FIRE, NOOP])
    assert b.model is not a.model
    pid = b.model.geom("proj0_0").id
    assert b.model.geom_contype[pid] == 0


def test_deterministic_same_seed_same_actions():
    def play():
        rng = np.random.default_rng(7)
        m = TanksMatch(seed=11)
        frames = []
        for _ in range(200):
            acts = [list(rng.uniform(-1, 1, 4)), list(rng.uniform(-1, 1, 4))]
            m.step(acts)
            frames.append(m.frame())
        return frames

    assert play() == play()


@pytest.mark.perf
def test_sim_cost():
    m = TanksMatch(seed=3)
    t0 = time.process_time()
    run(m, [NOOP, NOOP], P.MATCH_STEPS)
    cost = time.process_time() - t0
    print(f"sim cost: {cost:.3f} s CPU for {P.MATCH_STEPS} steps")
    assert m.done
    assert cost <= 0.5
