import math

import mujoco
import numpy as np

from arenabots_tanks import params
from arenabots_tanks.arena import generate_layout
from arenabots_tanks.model import build_mjcf
from physics_util import drive, heading, make


def _ctrl(model, left=0.0, right=0.0, turret=0.0, side=0):
    c = np.zeros(model.nu)
    c[model.actuator(f"tank{side}_left").id] = left
    c[model.actuator(f"tank{side}_right").id] = right
    c[model.actuator(f"tank{side}_turret").id] = turret
    return c


def test_model_compiles():
    model = mujoco.MjModel.from_xml_string(build_mjcf(generate_layout(0)))
    assert model.opt.timestep == params.TIMESTEP
    for side in (0, 1):
        model.body(f"tank{side}")
        model.body(f"turret{side}")
        for k in range(params.PROJECTILES_PER_TANK):
            model.body(f"proj{side}_{k}")
    model.geom("wall0")
    model.geom("block0")
    for a in range(model.nu):
        assert tuple(model.actuator_ctrlrange[a]) == (-1.0, 1.0)
    # data.ctrl[3*side:3*side+3] is (left, right, turret)
    names = [model.actuator(a).name for a in range(model.nu)]
    assert names == [f"tank{s}_{j}" for s in (0, 1) for j in ("left", "right", "turret")]
    # lidar geomgroup scheme: walls/blocks alone in GROUP_WORLD
    for g in range(model.ngeom):
        name = model.geom(g).name
        want = params.GROUP_WORLD if name.startswith(("wall", "block")) else None
        if want is not None or model.geom_group[g] == params.GROUP_WORLD:
            assert model.geom_group[g] == params.GROUP_WORLD and want is not None, name


def test_tanks_settle_at_rest():
    model, data = make()
    p0 = data.body("tank0").xpos.copy()
    drive(model, data, np.zeros(model.nu), 1.0)
    assert np.linalg.norm(data.body("tank0").xpos[:2] - p0[:2]) < 0.02
    assert abs(data.body("tank0").xpos[2] - p0[2]) < 0.03


def test_parked_projectiles_stay_put_and_collide_with_nothing():
    model, data = make()
    p0 = data.body("proj0_0").xpos.copy()
    drive(model, data, _ctrl(model, 1, 1), 1.0)
    assert np.allclose(data.body("proj0_0").xpos, p0, atol=1e-6)
    for side in (0, 1):
        for k in range(params.PROJECTILES_PER_TANK):
            g = model.geom(f"proj{side}_{k}")
            assert g.contype[0] == 0 and g.conaffinity[0] == 0


def test_full_forward_drives_straight():
    model, data = make()
    p0 = data.body("tank0").xpos[:2].copy()
    yaw0 = heading(data, 0)
    drive(model, data, _ctrl(model, 1, 1), 1.5)
    d = data.body("tank0").xpos[:2] - p0
    fwd = np.array([math.cos(yaw0), math.sin(yaw0)])
    lat = np.array([-fwd[1], fwd[0]])
    assert d @ fwd > 1.2
    assert abs(d @ lat) < 0.15


def test_top_speed_and_acceleration():
    model, data = make()
    drive(model, data, _ctrl(model, 1, 1), 0.5)
    v_half = np.linalg.norm(data.body("tank0").cvel[3:5])
    drive(model, data, _ctrl(model, 1, 1), 1.0)
    v_top = np.linalg.norm(data.body("tank0").cvel[3:5])
    assert 1.3 < v_top < 1.7
    assert v_half > 0.85 * v_top


def test_opposite_tracks_spin_in_place():
    model, data = make()
    p0 = data.body("tank0").xpos[:2].copy()
    state = {"prev": heading(data, 0), "total": 0.0}

    def track():
        h = heading(data, 0)
        state["total"] += (h - state["prev"] + math.pi) % (2 * math.pi) - math.pi
        state["prev"] = h

    drive(model, data, _ctrl(model, 1, -1), 1.0, on_step=track)
    assert abs(state["total"]) > 1.5
    assert np.linalg.norm(data.body("tank0").xpos[:2] - p0) < 0.2


def test_turret_has_inertia():
    model, data = make()
    jv = model.joint("tank0_turret").dofadr[0]
    drive(model, data, _ctrl(model, turret=1), 0.05)
    early = data.qvel[jv]
    drive(model, data, _ctrl(model, turret=1), 0.45)
    late = data.qvel[jv]
    assert late > 0
    assert early < 0.5 * late
    assert 0.8 * params.TURRET_MAX_RATE < late < 1.1 * params.TURRET_MAX_RATE


def test_turret_outturns_the_chassis():
    """The turret is the natural aiming tool: it turns faster than the chassis can spin."""
    model, data = make()
    jv = model.joint("tank0_turret").dofadr[0]
    drive(model, data, _ctrl(model, turret=1), 0.5)
    turret = data.qvel[jv]
    model, data = make()
    fv = model.joint("tank0_free").dofadr[0]
    drive(model, data, _ctrl(model, 1, -1), 0.5)
    spin = abs(data.qvel[fv + 5])
    assert turret > 1.1 * spin
    assert 6.0 < turret < 8.0
