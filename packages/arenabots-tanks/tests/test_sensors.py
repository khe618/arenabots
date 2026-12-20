"""Tanks observations (cone, line of sight, lidar, noise, delay, events) and the env object."""
import json
import math

import numpy as np
import pytest

from arenabots.contract import Environment
from arenabots_tanks import ENV
from arenabots_tanks import params as P
from arenabots_tanks.arena import Layout
from arenabots_tanks.game import TanksMatch

OPEN = Layout(blocks=[], spawns=((-3.0, -2.0, 0.0), (3.0, 2.0, math.pi)))
NOOP = [0.0, 0.0, 0.0, 0.0]
FIRE = [0.0, 0.0, 0.0, 1.0]


@pytest.fixture
def no_noise(monkeypatch):
    monkeypatch.setattr(P, "POS_NOISE_STD", 0.0)
    monkeypatch.setattr(P, "LIDAR_NOISE_STD", 0.0)


def duel(blocks=(), dist=3.0, seed=0):
    m = TanksMatch(seed=seed, layout=Layout(blocks=list(blocks), spawns=OPEN.spawns))
    m.place(0, -dist / 2, 0.0, 0.0)
    m.place(1, dist / 2, 0.0, math.pi)
    return m


def run(m, actions, steps):
    for _ in range(steps):
        m.step(actions)


# --- enemy cone and line of sight ---------------------------------------------
def test_enemy_visible_in_cone_with_clear_line(no_noise):
    m = duel()
    e = m.observe(0)["enemy"]
    assert e[0] == 1.0
    assert e[1] == pytest.approx(3.0, abs=0.05)  # straight ahead in the turret frame
    assert e[2] == pytest.approx(0.0, abs=0.05)
    # turned turret: the enemy is ahead-left of a turret pointing 20 deg right
    m = duel()
    m.place(0, -1.5, 0.0, 0.0, turret=-math.radians(20))
    e = m.observe(0)["enemy"]
    assert e[0] == 1.0
    assert e[2] > 0.5  # +y = left of the turret


def test_enemy_hidden_outside_cone(no_noise):
    m = duel()
    m.place(0, -1.5, 0.0, 0.0, turret=math.radians(40))
    assert m.observe(0)["enemy"] == [0.0, 0.0, 0.0, 0.0, 0.0]
    m = duel()
    m.place(0, -1.5, 0.0, math.pi)  # facing away
    assert m.observe(0)["enemy"][0] == 0.0


def test_enemy_hidden_behind_block(no_noise):
    m = duel(blocks=[(0.0, 0.0, 0.2, 0.4)])
    assert m.observe(0)["enemy"] == [0.0, 0.0, 0.0, 0.0, 0.0]
    assert m.observe(1)["enemy"][0] == 0.0


def test_enemy_relative_velocity(no_noise):
    m = duel()
    m.data.qvel[m._free_v[1]] = 1.0  # enemy moving +x, away from tank 0
    import mujoco
    mujoco.mj_forward(m.model, m.data)
    e = m.observe(0)["enemy"]
    assert e[0] == 1.0
    assert e[3] == pytest.approx(1.0, abs=0.05)


# --- lidar --------------------------------------------------------------------
def test_lidar_reads_wall_distance(no_noise):
    m = TanksMatch(seed=0, layout=OPEN)
    half = P.ARENA_SIZE / 2
    m.place(0, half - 1.0, 0.0, 0.0)  # chassis centre 1 m from the east wall, facing it
    m.place(1, -half + 1.0, -half + 1.0, 0.0)
    lid = m.observe(0)["lidar"]
    assert len(lid) == P.LIDAR_RAYS
    assert lid[0] == pytest.approx(1.0, abs=0.1)  # ray 0 = straight ahead
    assert lid[P.LIDAR_RAYS // 4] == pytest.approx(half, abs=0.1)  # left: north wall 4 m away
    assert lid[P.LIDAR_RAYS // 2] == pytest.approx(P.LIDAR_MAX)  # behind: 7 m -> max
    assert all(0.0 <= r <= P.LIDAR_MAX for r in lid)


def test_lidar_sees_blocks_not_tanks(no_noise):
    m = duel(blocks=[(0.0, 2.0, 0.3, 0.3)])
    m.place(0, -1.0, 0.0, 0.0)
    m.place(1, 0.0, 0.0, 0.0)  # enemy 1 m ahead: lidar ignores it
    lid = m.observe(0)["lidar"]
    assert lid[0] == pytest.approx(P.ARENA_SIZE / 2 + 1.0 if P.ARENA_SIZE / 2 + 1.0 < P.LIDAR_MAX
                                   else P.LIDAR_MAX, abs=0.1)
    m.place(0, 0.0, 0.0, math.pi / 2)  # facing +y: block face at y = 1.7
    assert m.observe(0)["lidar"][0] == pytest.approx(1.7, abs=0.1)


# --- delay, noise, events -----------------------------------------------------
def test_observation_is_delayed_two_steps(no_noise):
    m = duel()
    m.place(1, 1.5, 3.0, math.pi)  # out of the cone
    for _ in range(3):
        assert m.observe(0)["enemy"][0] == 0.0
        m.step([NOOP, NOOP])
    m.place(1, 1.5, 0.0, math.pi)  # teleport into view
    seen = []
    for _ in range(4):
        seen.append(m.observe(0)["enemy"][0])
        m.step([NOOP, NOOP])
    assert seen == [0.0, 0.0, 1.0, 1.0]


def test_first_steps_repeat_initial_observation(no_noise):
    m = duel()
    first = m.observe(0)
    m.step([[1.0, 1.0, 0.0, 0.0], NOOP])
    assert m.observe(0) == first
    m.step([[1.0, 1.0, 0.0, 0.0], NOOP])
    assert m.observe(0) == first
    m.step([[1.0, 1.0, 0.0, 0.0], NOOP])
    assert m.observe(0)["self"] != first["self"]


def test_self_state():
    m = duel()
    m._set_health(0, 70.0)
    s = m.observe(0)["self"]
    assert s[3:5] == pytest.approx([0.0, 1.0])  # sin, cos of yaw 0
    assert s[8] == pytest.approx(0.7)
    assert s[9] == pytest.approx(1.0)
    for _ in range(25):
        m.observe(0)
        m.step([[1.0, 1.0, 0.0, 0.0], NOOP])
    s = m.observe(0)["self"]
    assert s[0] > 0.3  # moving forward in its own frame
    assert abs(s[1]) < 0.1
    assert s[9] == pytest.approx(1.0 - 23 / P.MATCH_STEPS)  # delayed two steps


def test_noise_independent_per_side_and_seeded(monkeypatch):
    def lidars(seed):
        m = duel(seed=seed)
        out = []
        for _ in range(5):
            out.append([m.observe(0)["lidar"], m.observe(1)["lidar"]])
            m.step([NOOP, NOOP])
        return np.array(out)  # (step, side, ray)

    a, b, c = lidars(3), lidars(3), lidars(4)
    with monkeypatch.context() as mp:
        mp.setattr(P, "LIDAR_NOISE_STD", 0.0)
        mp.setattr(P, "POS_NOISE_STD", 0.0)
        clean = lidars(3)
    assert np.array_equal(a, b)  # seeded
    assert not np.array_equal(a, c)
    noise = a - clean
    assert 0.005 < np.std(noise) < 0.05
    assert not np.allclose(noise[:, 0], noise[:, 1])  # independent per side
    assert not np.allclose(noise[:, 0], -noise[:, 1])


def test_events_reported_once_two_steps_later():
    m = duel()
    hits, mine = [], []
    for k in range(30):
        ev = m.observe(1)["events"]
        mine.append(m.observe(0)["events"][3])
        hits.append(ev)
        m.step([FIRE if k == 0 else NOOP, NOOP])
    was_hit = [h[0] for h in hits]
    assert sum(was_hit) == 1.0
    assert sum(mine) == 1.0
    k = was_hit.index(1.0)
    h = hits[k]
    # shot came from tank 0 at -x; tank 1 faces -x, so the hit is on its front
    assert h[2] > 0.7 and abs(h[1]) < 0.7


def m_events(m):
    """Steps of a fresh duel at which a hit event appears in frame()['ev']."""
    out = []
    m.step([FIRE, NOOP])
    out.append(False)
    for _ in range(25):
        m.step([NOOP, NOOP])
        out.append(any(e["k"] == "hit" for e in m.frame()["ev"]))
    return out


def test_event_delay_matches_frame():
    ref = m_events(duel())
    hit_after_steps = ref.index(True) + 1  # m.steps when the hit event is in frame()
    m = duel()
    seen_at = None
    for k in range(30):
        if m.observe(1)["events"][0] == 1.0:
            seen_at = m.steps
            break
        m.step([FIRE if k == 0 else NOOP, NOOP])
    assert seen_at == hit_after_steps + P.SENSOR_DELAY_STEPS


def test_events_not_lost_when_observe_skipped():
    m = duel()
    m.step([FIRE, NOOP])
    run(m, [NOOP, NOOP], 25)
    assert m.observe(1)["events"][0] == 1.0
    assert m.observe(1)["events"][0] == 0.0  # reported once


def test_observation_json_serialisable_and_shapes():
    m = TanksMatch(seed=9)
    for _ in range(3):
        m.step([FIRE, FIRE])
    obs = m.observe(0)
    json.dumps(obs)
    assert set(obs) == {"self", "enemy", "lidar", "events"}
    assert [len(obs[k]) for k in ("self", "enemy", "lidar", "events")] == [10, 5, 16, 4]
    assert all(type(v) is float for k in obs for v in obs[k])


# --- environment object ---------------------------------------------------------
def test_environment_object():
    assert isinstance(ENV, Environment)
    assert (ENV.name, ENV.version, ENV.replay_schema) == ("tanks", "0.2.0", "tanks/3")
    c = ENV.config
    assert (c.steps, c.control_hz, c.series_len) == (1200, 20, 4)
    assert (c.step_budget_s, c.match_budget_s, c.reset_budget_s, c.step_hard_limit_s) == \
        (0.001, 1.2, 2.0, 0.05)
    assert ENV.action_size == 4 and ENV.noop_action == [0.0, 0.0, 0.0, 0.0]
    assert set(ENV.house_bots) == {"random", "heuristic"}
    assert list(ENV.templates) == ["heuristic", "ppo"]
    assert ENV.viewer_scene.name == "scene.js" and ENV.guide.name == "GUIDE.md"
    m = ENV.new_match(4)
    assert isinstance(m, TanksMatch) and m.seed == 4


def test_sanitize_action():
    s = ENV.sanitize_action
    assert s([0.5, -2.0, 3, 1]) == [0.5, -1.0, 1.0, 1.0]
    assert s((0, 0, 0, 0)) == [0.0, 0.0, 0.0, 0.0]
    assert all(type(v) is float for v in s([1, 0, 0, 0]))
    for bad in ([float("nan"), 0, 0, 0], [0, float("inf"), 0, 0], [0, 0, 0], [0, 0, 0, 0, 0],
                "abcd", None, 5, {"a": 1}, [0, "x", 0, 0], [0, None, 0, 0], [[0], 0, 0, 0],
                [10**400, 0, 0, 0], [0, 0, 0, -10**400]):
        assert s(bad) is None, bad


def test_registry_finds_tanks():
    from arenabots.registry import get_env
    assert get_env("tanks").name == "tanks"

