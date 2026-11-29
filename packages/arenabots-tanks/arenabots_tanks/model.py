"""MJCF for a Tanks match: floor, walls, blocks, two tanks and their projectile pools.

Names (stable; game.py, sensors.py and the viewer rely on them):

    bodies     tank{s} (chassis), turret{s}, wheel{s}_l / wheel{s}_r, proj{s}_{k}
    geoms      tank{s} (chassis box), caster{s}_f / caster{s}_b, wheel{s}_l /
               wheel{s}_r, turret{s}, barrel{s}, proj{s}_{k}, wall{k}, block{k},
               floor
    joints     tank{s}_free, tank{s}_wheel_l, tank{s}_wheel_r, tank{s}_turret,
               proj{s}_{k} (free)
    sites      muzzle{s} (+x of the turret frame at MUZZLE_OFFSET: a projectile
               spawned there clears its own barrel)
    actuators  tank{s}_left, tank{s}_right, tank{s}_turret, in that order for
               s = 0 then 1, so data.ctrl[3*s:3*s+3] is (left, right, turret).
               Every actuator has ctrlrange [-1, 1]; `gear` scales to torque.

Collision bits and geom groups: see the params.py docstring.

Projectile parking (the mechanism game.py must use): a parked projectile sits
at park_pose(side, k) (z = PARK_Z, below the floor) with zero velocity; its
geom has contype = conaffinity = 0 and its body has gravcomp = 1, so it
neither collides nor falls. To fire: set model.geom_contype / geom_conaffinity
(and the body-level body_contype / body_conaffinity, which MuJoCo >= 3.1 uses
for broadphase filtering) to BIT_PROJ / (BIT_WORLD | BIT_TANK) and model.body_gravcomp to 0, then write
its free-joint qpos/qvel at the muzzle. To park again: reverse those
fields and write park_pose() with zero qvel. Mutating these model fields is
safe because each match compiles its own MjModel.
"""

from __future__ import annotations

import math

from . import params as P
from .arena import Layout


def _f(*xs: float) -> str:
    return " ".join(f"{x:.6g}" for x in xs)


def park_pose(side: int, k: int) -> tuple[float, float, float]:
    """Where projectile k of `side` waits below the floor while unused."""
    return (k * P.PARK_SPACING, (2 * side - 1) * P.PARK_SPACING, P.PARK_Z)


_WORLD_COL = (f'contype="{P.BIT_WORLD}" conaffinity="{P.BIT_TANK | P.BIT_PROJ}"')
_TANK_COL = (f'contype="{P.BIT_TANK}" conaffinity="{P.BIT_WORLD | P.BIT_TANK | P.BIT_PROJ}" '
             f'group="{P.GROUP_TANK}"')


def _world(layout: Layout) -> list[str]:
    half = P.ARENA_SIZE / 2
    t = P.WALL_THICKNESS / 2
    h = P.WALL_HEIGHT / 2
    col = f'{_WORLD_COL} group="{P.GROUP_WORLD}"'
    out = [
        f'<geom name="floor" type="plane" size="{_f(half + 1, half + 1, 0.1)}" '
        f'friction="{_f(P.FLOOR_FRICTION, 0.005, 0.0001)}" {_WORLD_COL} '
        f'group="{P.GROUP_FLOOR}" material="floor"/>'
    ]
    walls = [  # (x, y, half_x, half_y): north, south, east, west
        (0.0, half + t, half + 2 * t, t),
        (0.0, -half - t, half + 2 * t, t),
        (half + t, 0.0, t, half + 2 * t),
        (-half - t, 0.0, t, half + 2 * t),
    ]
    for k, (x, y, sx, sy) in enumerate(walls):
        out.append(f'<geom name="wall{k}" type="box" pos="{_f(x, y, h)}" '
                   f'size="{_f(sx, sy, h)}" {col} material="wall"/>')
    bh = P.BLOCK_HEIGHT / 2
    for k, (cx, cy, hw, hh) in enumerate(layout.blocks):
        out.append(f'<geom name="block{k}" type="box" pos="{_f(cx, cy, bh)}" '
                   f'size="{_f(hw, hh, bh)}" {col} material="block"/>')
    return out


def _tank(s: int, spawn) -> str:
    x, y, yaw = spawn
    lx, ly, lz = (v / 2 for v in P.CHASSIS_SIZE)
    col = _TANK_COL
    caster_z = P.CASTER_RADIUS - P.CHASSIS_Z
    wy = P.WHEEL_TRACK / 2
    turret_z = lz + P.TURRET_HEIGHT / 2
    yi = P.TURRET_YAW_INERTIA
    wheels = []
    for tag, sgn in (("l", 1), ("r", -1)):
        wheels.append(f"""
      <body name="wheel{s}_{tag}" pos="{_f(0, sgn * wy, P.WHEEL_Z)}">
        <joint name="tank{s}_wheel_{tag}" type="hinge" axis="0 1 0" damping="{P.WHEEL_DAMPING:g}"/>
        <geom name="wheel{s}_{tag}" type="sphere" size="{P.WHEEL_RADIUS:g}" mass="{P.WHEEL_MASS:g}"
              friction="{_f(P.WHEEL_FRICTION, 0.005, 0.0001)}" priority="1" {col} material="wheel"/>
      </body>""")
    casters = []
    for tag, sgn in (("f", 1), ("b", -1)):
        casters.append(f"""
      <geom name="caster{s}_{tag}" type="sphere" size="{P.CASTER_RADIUS:g}"
            pos="{_f(sgn * P.CASTER_OFFSET, 0, caster_z)}" mass="{P.CASTER_MASS:g}"
            condim="1" priority="1" {col} material="wheel"/>""")
    return f"""
    <body name="tank{s}" pos="{_f(x, y, P.CHASSIS_Z)}" quat="{_f(math.cos(yaw / 2), 0, 0, math.sin(yaw / 2))}">
      <freejoint name="tank{s}_free"/>
      <geom name="tank{s}" type="box" size="{_f(lx, ly, lz)}" mass="{P.CHASSIS_MASS:g}"
            friction="{_f(P.CHASSIS_FRICTION, 0.005, 0.0001)}" {col} material="team{s}"/>{"".join(casters)}{"".join(wheels)}
      <body name="turret{s}" pos="{_f(0, 0, turret_z)}">
        <joint name="tank{s}_turret" type="hinge" axis="0 0 1" damping="{P.TURRET_DAMPING:g}"/>
        <inertial pos="0 0 0" mass="{P.TURRET_MASS:g}" diaginertia="{_f(yi / 2, yi / 2, yi)}"/>
        <geom name="turret{s}" type="cylinder" size="{_f(P.TURRET_RADIUS, P.TURRET_HEIGHT / 2)}"
              mass="0" {col} material="team{s}"/>
        <geom name="barrel{s}" type="capsule" size="{P.BARREL_RADIUS:g}"
              fromto="{_f(P.TURRET_RADIUS / 2, 0, 0, P.BARREL_LENGTH, 0, 0)}"
              mass="0" {col} material="barrel"/>
        <site name="muzzle{s}" pos="{_f(P.MUZZLE_OFFSET, 0, 0)}" size="0.01"/>
      </body>
    </body>"""


def _projectiles(side: int) -> list[str]:
    out = []
    for k in range(P.PROJECTILES_PER_TANK):
        px, py, pz = park_pose(side, k)
        out.append(f"""
    <body name="proj{side}_{k}" pos="{_f(px, py, pz)}" gravcomp="1">
      <freejoint name="proj{side}_{k}"/>
      <geom name="proj{side}_{k}" type="sphere" size="{P.PROJECTILE_RADIUS:g}"
            mass="{P.PROJECTILE_MASS:g}" contype="0" conaffinity="0"
            group="{P.GROUP_PROJ}" material="team{side}"/>
    </body>""")
    return out


def _actuators(s: int) -> list[str]:
    lim = 'ctrllimited="true" ctrlrange="-1 1"'
    return [
        f'<motor name="tank{s}_left" joint="tank{s}_wheel_l" gear="{P.WHEEL_TORQUE:g}" {lim}/>',
        f'<motor name="tank{s}_right" joint="tank{s}_wheel_r" gear="{P.WHEEL_TORQUE:g}" {lim}/>',
        f'<motor name="tank{s}_turret" joint="tank{s}_turret" gear="{P.TURRET_TORQUE:g}" {lim}/>',
    ]


def build_mjcf(layout: Layout) -> str:
    """The full MJCF document for one match on `layout`."""
    world = "\n    ".join(_world(layout))
    tanks = "".join(_tank(s, layout.spawns[s]) for s in (0, 1))
    projs = "".join(p for s in (0, 1) for p in _projectiles(s))
    acts = "\n    ".join(a for s in (0, 1) for a in _actuators(s))
    return f"""<mujoco model="arenabots_tanks">
  <compiler angle="radian" autolimits="true"/>
  <option timestep="{P.TIMESTEP:g}" gravity="0 0 {-P.GRAVITY:g}" integrator="implicitfast"/>
  <asset>
    <material name="floor" rgba="0.35 0.37 0.4 1"/>
    <material name="wall" rgba="0.55 0.55 0.6 1"/>
    <material name="block" rgba="0.6 0.5 0.4 1"/>
    <material name="wheel" rgba="0.15 0.15 0.15 1"/>
    <material name="barrel" rgba="0.2 0.2 0.2 1"/>
    <material name="team0" rgba="0.9 0.3 0.2 1"/>
    <material name="team1" rgba="0.2 0.5 0.9 1"/>
  </asset>
  <worldbody>
    {world}{tanks}{projs}
  </worldbody>
  <actuator>
    {acts}
  </actuator>
</mujoco>
"""
