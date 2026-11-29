"""Test helpers: build a model and drive actuators by stepping MuJoCo directly."""
import math

import mujoco
import numpy as np

from arenabots_tanks.arena import Layout
from arenabots_tanks.model import build_mjcf

OPEN = Layout(blocks=[], spawns=((-3.0, -2.0, 0.0), (3.0, 2.0, math.pi)))


def make(layout=OPEN):
    model = mujoco.MjModel.from_xml_string(build_mjcf(layout))
    data = mujoco.MjData(model)
    mujoco.mj_forward(model, data)
    return model, data


def heading(data, side):
    q = data.body(f"tank{side}").xquat
    w, x, y, z = q
    return math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))


def drive(model, data, ctrl, seconds, on_step=None):
    """Hold `ctrl` (len == model.nu) for `seconds`, stepping MuJoCo."""
    data.ctrl[:] = np.asarray(ctrl, dtype=float)
    for _ in range(int(round(seconds / model.opt.timestep))):
        mujoco.mj_step(model, data)
        if on_step is not None:
            on_step()
