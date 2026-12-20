"""Tanks match rules: firing, ammo, projectiles, damage and match end."""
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


def test_ammo_limits_fire_rate():
    m = TanksMatch(seed=0, layout=OPEN)
    assert m.ammo == [P.AMMO_MAX, P.AMMO_MAX]
    min_ammo = P.AMMO_MAX
    for _ in range(60):  # 3 s
        m.step([FIRE, NOOP])
        min_ammo = min(min_ammo, m.ammo[0])
        assert 0 <= m.ammo[0] <= P.AMMO_MAX
    assert 5 <= m.stats[0]["shots"] <= 9
    assert min_ammo < P.AMMO_PER_SHOT  # the burst emptied the gun
    assert m.stats[1]["shots"] == 0
    assert m.ammo[1] == P.AMMO_MAX


def test_ammo_refills_to_max():
    m = TanksMatch(seed=0, layout=OPEN)
    for _ in range(20):  # 1 s of fire: the 4-shot burst and more
        m.step([FIRE, NOOP])
    for _ in range(int(P.CONTROL_HZ * P.AMMO_MAX / P.AMMO_REGEN_PER_S) + 1):
        m.step([NOOP, NOOP])
    assert m.ammo[0] == P.AMMO_MAX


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
    assert set(f["tanks"][0]) == {"x", "y", "yaw", "tur", "hp", "ammo"}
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
        m.ammo[0] = P.AMMO_MAX  # test-only: defeat ammo and cooldown to empty the pool
        m._last_shot[0] = -1e9
        m.step([FIRE, NOOP])
    assert m.stats[0]["shots"] == P.PROJECTILES_PER_TANK
    proj = m.frame()["proj"]
    assert len(proj) == P.PROJECTILES_PER_TANK
    # [side, slot, x, y, z]: a stable slot id lets the viewer tell shells apart
    assert all(len(q) == 5 and q[0] == 0 for q in proj)
    assert sorted(q[1] for q in proj) == list(range(P.PROJECTILES_PER_TANK))


def test_clean_action_rejects_strings_and_huge_ints():
    from arenabots_tanks.game import _clean_action
    assert _clean_action("1234") == [0.0, 0.0, 0.0, 0.0]
    assert _clean_action(b"1234") == [0.0, 0.0, 0.0, 0.0]
    assert _clean_action([10**400, 0.5, 0, 1]) == [0.0, 0.0, 0.0, 0.0]
    assert _clean_action([[10**400], 0, 0, 0]) == [0.0, 0.0, 0.0, 0.0]
    m = TanksMatch(seed=0, layout=OPEN)
    m.step([[10**400, 0, 0, 0], "1234"])  # must not raise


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
    assert h["params"]["cone_half_angle"] == P.CONE_HALF_ANGLE  # the viewer draws the sensor cone
    assert h["params"]["sensor_range"] == P.SENSOR_RANGE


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
    """One no-op match as the referee runs it: both sides observe every step.

    Best of 3: this machine's CPU time per match swings ~2x under background load
    (seen 0.16-0.55 s for the same match), so one sample makes a flaky test.
    """
    costs = []
    for _ in range(3):
        m = TanksMatch(seed=3)
        t0 = time.process_time()
        while not m.done:
            m.observe(0)
            m.observe(1)
            m.step([NOOP, NOOP])
        costs.append(time.process_time() - t0)
        assert m.steps == P.MATCH_STEPS
    cost = min(costs)
    print(f"sim cost: {cost:.3f} s CPU (best of {[round(c, 3) for c in costs]}) "
          f"for {P.MATCH_STEPS} steps incl. both observes")
    assert cost <= 0.5


# --- Task 5 review carry-overs ---------------------------------------------------
def test_muzzle_position_is_current_when_firing():
    import mujoco
    m = TanksMatch(seed=0, layout=OPEN)
    run(m, [[1.0, 1.0, 1.0, 0.0], NOOP], 30)  # moving and turning the turret
    fresh = mujoco.MjData(m.model)
    fresh.qpos[:] = m.data.qpos
    mujoco.mj_kinematics(m.model, fresh)
    want = np.array(fresh.site_xpos[m._muzzle[0]])
    m._try_fire(0)
    q = m._p_q[0]
    assert np.allclose(m.data.qpos[q:q + 3], want, atol=1e-9)


def test_hit_wins_over_simultaneous_miss():
    import mujoco
    m = duel()
    p = 0  # projectile 0 of side 0, placed touching the floor and tank 1's chassis
    m._set_collision(p, P.BIT_PROJ, P.BIT_WORLD | P.BIT_TANK)
    m.model.body_gravcomp[m._p_body[p]] = 1.0 - P.PROJECTILE_GRAVITY_SCALE
    m._p_state[p] = 1  # flying
    face = 1.5 - P.CHASSIS_SIZE[0] / 2  # x of tank 1's front (-x) face
    q = m._p_q[p]
    m.data.qpos[q:q + 3] = (face - P.PROJECTILE_RADIUS + 0.005, 0.1, P.PROJECTILE_RADIUS - 0.005)
    mujoco.mj_forward(m.model, m.data)
    others = set()
    for c in m.data.contact:
        g = {int(c.geom1), int(c.geom2)}
        if m._p_geom[p] in g:
            others |= g - {m._p_geom[p]}
    assert m.model.geom("floor").id in others  # the setup really touches both
    assert any(m._tank_of_geom[g] == 1 for g in others)
    m._scan_contacts()
    assert m.health[1] == pytest.approx(90.0)
    assert [e["k"] for e in m._events] == ["hit"]


def test_hit_event_uses_tgt_key():
    m = duel()
    m.step([FIRE, NOOP])
    evs = []
    for _ in range(20):
        m.step([NOOP, NOOP])
        evs += [e for e in m.frame()["ev"] if e["k"] == "hit"]
    assert len(evs) == 1
    assert evs[0]["tgt"] == 1 and "t" not in evs[0]


def test_health_clamped_at_zero():
    m = duel()
    m._set_health(1, 5.0)
    m.step([FIRE, NOOP])
    run(m, [NOOP, NOOP], 20)
    assert m.done
    assert m.health[1] == 0.0
    assert m.frame()["tanks"][1]["hp"] == 0.0
    assert m.result().stats["health"][1] == 0.0


# --- Task 7 balance ----------------------------------------------------------------
def diagonal_duel(dist):
    """Two tanks `dist` apart on the arena diagonal, facing each other, at rest."""
    m = TanksMatch(seed=0, layout=OPEN)
    c = dist / 2 / math.sqrt(2)
    m.place(0, -c, -c, math.pi / 4)
    m.place(1, c, c, -3 * math.pi / 4)
    return m


@pytest.mark.parametrize("dist", [1.0, 2.0, 4.0, 6.0, 8.0, 9.5])
def test_shots_reach_across_the_arena(dist):
    """Range ~ arena scale: spawns are ~9 m apart, so a flat shot must land at any range
    from point blank to most of the 11.3 m diagonal."""
    m = diagonal_duel(dist)
    m.step([FIRE, NOOP])
    run(m, [NOOP, NOOP], 30)
    assert m.stats[0]["hits"] == 1


def test_hit_shove_is_visible():
    """A hit visibly shoves the target (10-50 cm), far more than the shooter's recoil."""
    m = duel()
    before = [chassis_xy(m, 0), chassis_xy(m, 1)]
    m.step([FIRE, NOOP])
    run(m, [NOOP, NOOP], 30)
    shove = (chassis_xy(m, 1) - before[1])[0]
    recoil = -(chassis_xy(m, 0) - before[0])[0]
    assert 0.1 <= shove <= 0.5
    assert 0.005 <= recoil <= 0.1
    assert shove > 3 * recoil
