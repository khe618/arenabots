"""TanksMatch: physics stepping, firing, ammo, projectiles, damage and match end.

Design notes
- One MjModel per match: firing mutates model.geom_contype / geom_conaffinity /
  body_gravcomp of projectile bodies (see model.py), so matches never share it.
- Stepping: while no projectile is flying, a control step is one
  mj_step(nstep=SUBSTEPS) call; while any is flying the substeps run one at a
  time and data.contact is scanned after each, so no hit is missed.
- A projectile that hits the enemy tank deals DAMAGE once, becomes "spent"
  (ignored by the contact scan) and stays in the physics for HIT_PARK_DELAY_S
  (counted in substeps, across control steps) before it is parked, so the
  contact resolves fully: that push is the shove, the same wherever in a
  control step the hit lands. On top of that contact push, the hit adds
  HIT_SHOVE_SPEED of horizontal velocity to the target's chassis along the
  shot's horizontal heading (a light projectile alone barely moves a tank).
  A projectile touching anything else (floor, wall, block, its own tank after
  SELF_HIT_GRACE_S) is parked at once and reported as a "miss".
- A projectile touching the enemy tank and something else in the same substep
  is a hit: the contact scan looks for enemy-tank contacts before misses.
- After the substeps, mj_kinematics refreshes the derived positions (xpos,
  site_xpos, geom_xpos), which mj_step leaves one physics step stale, so firing
  and the sensors read the current pose.
- Health never goes below 0.
- Recoil is an instantaneous velocity change of the shooter's chassis free
  joint: -(projectile mass * muzzle velocity) / tank subtree mass.
"""

from __future__ import annotations

import math

import mujoco
import numpy as np

from arenabots.contract import MatchResult

from . import params as P
from .arena import Layout, generate_layout
from .model import build_mjcf, park_pose
from .sensors import Sensors

_PARKED, _FLYING, _SPENT = 0, 1, 2
_N = P.PROJECTILES_PER_TANK


def _yaw(q) -> float:
    w, x, y, z = q
    return math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))


def _wrap(a: float) -> float:
    return (a + math.pi) % (2 * math.pi) - math.pi


def _clean_action(raw) -> list[float]:
    """[left, right, turret, fire]: non-finite -> 0, missing -> 0, drives clipped to [-1, 1]."""
    if isinstance(raw, (str, bytes, bytearray)):
        return [0.0, 0.0, 0.0, 0.0]
    try:  # fast path: a flat sequence of numbers (the referee always sends one)
        vals = [float(v) for v in raw[:4]]
    except (TypeError, ValueError, IndexError, KeyError, OverflowError):
        try:
            vals = np.asarray(raw, dtype=float).ravel()[:4].tolist()
        except (TypeError, ValueError, OverflowError):
            vals = []
    out = [0.0, 0.0, 0.0, 0.0]
    for i, v in enumerate(vals):
        if math.isfinite(v):
            out[i] = v if i == 3 else min(1.0, max(-1.0, v))
    return out


class TanksMatch:
    def __init__(self, seed: int, layout: Layout | None = None):
        self.seed = seed
        self.layout = layout if layout is not None else generate_layout(seed)
        self.model = mujoco.MjModel.from_xml_string(build_mjcf(self.layout))
        self.data = mujoco.MjData(self.model)
        m = self.model

        self.health = [P.HEALTH_MAX, P.HEALTH_MAX]
        self.ammo = [P.AMMO_MAX, P.AMMO_MAX]
        self.time_s = 0.0
        self.steps = 0
        self.done = False
        self.stats = {s: {"shots": 0, "hits": 0, "damage_dealt": 0.0} for s in (0, 1)}
        self._result: MatchResult | None = None
        self._events: list[dict] = []
        self._last_shot = [-math.inf, -math.inf]
        self._substep = 0

        # tank lookups
        self._tank_body = [m.body(f"tank{s}").id for s in (0, 1)]
        self._tank_mass = [float(m.body_subtreemass[b]) for b in self._tank_body]
        self._free_q = [int(m.jnt_qposadr[m.joint(f"tank{s}_free").id]) for s in (0, 1)]
        self._free_v = [int(m.jnt_dofadr[m.joint(f"tank{s}_free").id]) for s in (0, 1)]
        self._turret_q = [int(m.jnt_qposadr[m.joint(f"tank{s}_turret").id]) for s in (0, 1)]
        self._tank_dofs = [np.flatnonzero(m.body_rootid[m.dof_bodyid] == b) for b in self._tank_body]
        self._muzzle = [m.site(f"muzzle{s}").id for s in (0, 1)]
        root_of_geom = m.body_rootid[m.geom_bodyid]
        self._tank_of_geom = np.full(m.ngeom, -1, dtype=int)
        for s, b in enumerate(self._tank_body):
            self._tank_of_geom[root_of_geom == b] = s

        # projectile lookups, index p = side * _N + k
        self._proj_of_geom = np.full(m.ngeom, -1, dtype=int)
        self._p_body, self._p_geom, self._p_q, self._p_v = [], [], [], []
        for s in (0, 1):
            for k in range(_N):
                body = m.body(f"proj{s}_{k}").id
                geom = m.geom(f"proj{s}_{k}").id
                jnt = m.body_jntadr[body]
                self._p_body.append(body)
                self._p_geom.append(geom)
                self._p_q.append(int(m.jnt_qposadr[jnt]))
                self._p_v.append(int(m.jnt_dofadr[jnt]))
                self._proj_of_geom[geom] = s * _N + k
        self._p_state = [_PARKED] * (2 * _N)
        self._p_fired = [0] * (2 * _N)  # substep index at firing
        self._p_spent = [0] * (2 * _N)  # substep index of the hit
        self._p_dir = [(0.0, 0.0)] * (2 * _N)  # horizontal unit direction of the shot
        self._hit_park_substeps = max(1, round(P.HIT_PARK_DELAY_S / P.TIMESTEP))

        mujoco.mj_forward(m, self.data)
        self._sensors = Sensors(self)

    # --- test-only hooks ------------------------------------------------------
    def place(self, side: int, x: float, y: float, yaw: float, turret: float = 0.0) -> None:
        """TEST HOOK: teleport a tank to (x, y, yaw) at rest with the given turret angle."""
        q, d = self._free_q[side], self.data
        d.qpos[q:q + 3] = (x, y, P.CHASSIS_Z)
        d.qpos[q + 3:q + 7] = (math.cos(yaw / 2), 0.0, 0.0, math.sin(yaw / 2))
        d.qpos[self._turret_q[side]] = turret
        d.qvel[self._tank_dofs[side]] = 0.0
        mujoco.mj_forward(self.model, d)
        self._sensors.retake(self.steps)

    def _set_health(self, side: int, hp: float) -> None:
        """TEST HOOK: overwrite a tank's health."""
        self.health[side] = float(hp)

    # --- Match protocol -------------------------------------------------------
    def observe(self, side: int) -> dict:
        return self._sensors.observe(side)

    def step(self, actions) -> None:
        if self.done:
            return
        for s in (0, 1):  # the delayed observations need every step's snapshot
            self._sensors.ensure(s, self.steps)
        self._events = []
        acts = [_clean_action(actions[s] if s < len(actions) else None) for s in (0, 1)]
        for s in (0, 1):
            self.data.ctrl[3 * s:3 * s + 3] = acts[s][:3]
            self.ammo[s] = min(P.AMMO_MAX, self.ammo[s] + P.AMMO_REGEN_PER_S / P.CONTROL_HZ)
        for s in (0, 1):
            if acts[s][3] > 0:
                self._try_fire(s)
        self._physics()
        self.steps += 1
        self.time_s = self.steps / P.CONTROL_HZ
        self._check_end()

    def result(self) -> MatchResult:
        if self._result is None:
            raise RuntimeError("match is not finished")
        return self._result

    def frame(self) -> dict:
        d = self.data
        tanks = []
        for s in (0, 1):
            q = self._free_q[s]
            tanks.append({
                "x": round(float(d.qpos[q]), 3),
                "y": round(float(d.qpos[q + 1]), 3),
                "yaw": round(_yaw(d.qpos[q + 3:q + 7]), 3),
                "tur": round(_wrap(float(d.qpos[self._turret_q[s]])), 3),
                "hp": round(self.health[s], 2),
                "ammo": round(self.ammo[s], 2),
            })
        proj = []
        for p, st in enumerate(self._p_state):
            if st == _FLYING:
                q = self._p_q[p]
                # [side, slot, x, y, z]: the slot id is stable for a shell's whole flight
                proj.append([p // _N, p % _N] + [round(float(v), 3) for v in d.qpos[q:q + 3]])
        return {"t": round(self.time_s, 3), "tanks": tanks, "proj": proj, "ev": list(self._events)}

    def header(self) -> dict:
        return {
            "arena": [P.ARENA_SIZE, P.ARENA_SIZE],
            "blocks": [list(b) for b in self.layout.blocks],
            "spawns": [list(sp) for sp in self.layout.spawns],
            "params": {
                "chassis_size": list(P.CHASSIS_SIZE),
                "chassis_z": P.CHASSIS_Z,
                "wheel_radius": P.WHEEL_RADIUS,
                "wheel_track": P.WHEEL_TRACK,
                "turret_radius": P.TURRET_RADIUS,
                "turret_height": P.TURRET_HEIGHT,
                "barrel_length": P.BARREL_LENGTH,
                "barrel_radius": P.BARREL_RADIUS,
                "projectile_radius": P.PROJECTILE_RADIUS,
                "wall_height": P.WALL_HEIGHT,
                "wall_thickness": P.WALL_THICKNESS,
                "block_height": P.BLOCK_HEIGHT,
                "health_max": P.HEALTH_MAX,
                "ammo_max": P.AMMO_MAX,
                "cone_half_angle": P.CONE_HALF_ANGLE,
                "sensor_range": P.SENSOR_RANGE,
            },
        }

    # --- internals ------------------------------------------------------------
    def _try_fire(self, s: int) -> None:
        if self.ammo[s] < P.AMMO_PER_SHOT:
            return
        if self.time_s - self._last_shot[s] < P.COOLDOWN_S - 1e-9:
            return
        free = [p for p in range(s * _N, (s + 1) * _N) if self._p_state[p] == _PARKED]
        if not free:
            return
        p = free[0]
        m, d = self.model, self.data
        axis = d.site_xmat[self._muzzle[s]].reshape(3, 3)[:, 0]
        yaw = math.atan2(axis[1], axis[0])
        elev = math.asin(max(-1.0, min(1.0, float(axis[2])))) + P.MUZZLE_PITCH
        direction = np.array([math.cos(elev) * math.cos(yaw),
                              math.cos(elev) * math.sin(yaw), math.sin(elev)])
        fv = self._free_v[s]
        shot_v = P.MUZZLE_SPEED * direction
        # activate (see model.py's parking notes)
        self._set_collision(p, P.BIT_PROJ, P.BIT_WORLD | P.BIT_TANK)
        m.body_gravcomp[self._p_body[p]] = 1.0 - P.PROJECTILE_GRAVITY_SCALE
        q, v = self._p_q[p], self._p_v[p]
        d.qpos[q:q + 3] = d.site_xpos[self._muzzle[s]]
        d.qpos[q + 3:q + 7] = (1.0, 0.0, 0.0, 0.0)
        d.qvel[v:v + 3] = shot_v + d.qvel[fv:fv + 3]
        d.qvel[v + 3:v + 6] = 0.0
        # recoil: equal and opposite impulse on the chassis, as a velocity change
        d.qvel[fv:fv + 3] -= P.PROJECTILE_MASS * shot_v / self._tank_mass[s]
        self._p_state[p] = _FLYING
        self._p_fired[p] = self._substep
        h = math.hypot(direction[0], direction[1])
        self._p_dir[p] = (float(direction[0]) / h, float(direction[1]) / h) if h > 1e-9 else (0.0, 0.0)
        self.ammo[s] -= P.AMMO_PER_SHOT
        self._last_shot[s] = self.time_s
        self.stats[s]["shots"] += 1
        self._events.append({"k": "shot", "s": s})

    def _set_collision(self, p: int, contype: int, conaffinity: int) -> None:
        # MuJoCo >= 3.1 also caches the OR of a body's geom bits in
        # body_contype / body_conaffinity for broadphase filtering; both levels
        # must change or the projectile passes through everything.
        m, g, b = self.model, self._p_geom[p], self._p_body[p]
        m.geom_contype[g] = contype
        m.geom_conaffinity[g] = conaffinity
        m.body_contype[b] = contype
        m.body_conaffinity[b] = conaffinity

    def _park(self, p: int) -> None:
        m, d = self.model, self.data
        self._set_collision(p, 0, 0)
        m.body_gravcomp[self._p_body[p]] = 1.0
        q, v = self._p_q[p], self._p_v[p]
        d.qpos[q:q + 3] = park_pose(p // _N, p % _N)
        d.qpos[q + 3:q + 7] = (1.0, 0.0, 0.0, 0.0)
        d.qvel[v:v + 6] = 0.0
        self._p_state[p] = _PARKED

    def _miss(self, p: int) -> None:
        q = self._p_q[p]
        x, y = (round(float(c), 3) for c in self.data.qpos[q:q + 2])
        self._park(p)
        self._events.append({"k": "miss", "s": p // _N, "x": x, "y": y})

    def _busy(self) -> bool:
        return any(st != _PARKED for st in self._p_state)

    def _physics(self) -> None:
        m, d = self.model, self.data
        done = 0
        while done < P.SUBSTEPS:
            if not self._busy():
                mujoco.mj_step(m, d, nstep=P.SUBSTEPS - done)
                self._substep += P.SUBSTEPS - done
                break
            mujoco.mj_step(m, d)
            self._substep += 1
            done += 1
            self._scan_contacts()
            for p, st in enumerate(self._p_state):
                if st == _SPENT and self._substep - self._p_spent[p] >= self._hit_park_substeps:
                    self._park(p)
        for p, st in enumerate(self._p_state):
            if st == _FLYING:
                age = (self._substep - self._p_fired[p]) * P.TIMESTEP
                if age > P.PROJECTILE_MAX_AGE_S or d.qpos[self._p_q[p] + 2] < -1.0:
                    self._miss(p)
        mujoco.mj_kinematics(m, d)

    def _chassis_yaw(self, side: int) -> float:
        q = self._free_q[side]
        return _yaw(self.data.qpos[q + 3:q + 7])

    def _scan_contacts(self) -> None:
        d = self.data
        if d.ncon == 0:
            return
        g1 = np.asarray(d.contact.geom1)
        g2 = np.asarray(d.contact.geom2)
        p1 = self._proj_of_geom[g1]
        p2 = self._proj_of_geom[g2]
        pairs = []
        for i in np.flatnonzero((p1 >= 0) | (p2 >= 0)):
            p, other = (int(p1[i]), int(g2[i])) if p1[i] >= 0 else (int(p2[i]), int(g1[i]))
            pairs.append((p, int(self._tank_of_geom[other])))
        # hits first: a projectile touching the enemy and the floor at once is a hit
        for p, owner in pairs:
            side = p // _N
            if self._p_state[p] == _FLYING and owner == 1 - side:
                self._hit(p, side, owner)
        for p, owner in pairs:
            if self._p_state[p] != _FLYING:
                continue
            side = p // _N
            if owner == side:
                age = (self._substep - self._p_fired[p]) * P.TIMESTEP
                if age >= P.SELF_HIT_GRACE_S:
                    self._miss(p)
            else:
                self._miss(p)

    def _hit(self, p: int, shooter: int, target: int) -> None:
        self._p_state[p] = _SPENT
        self._p_spent[p] = self._substep
        self.health[target] = max(0.0, self.health[target] - P.DAMAGE)
        st = self.stats[shooter]
        st["hits"] += 1
        st["damage_dealt"] += P.DAMAGE
        # the shove (see the module notes): along the barrel's heading at firing, not the
        # projectile's velocity now, which the contact has already deflected
        ux, uy = self._p_dir[p]
        fv = self._free_v[target]
        self.data.qvel[fv] += P.HIT_SHOVE_SPEED * ux
        self.data.qvel[fv + 1] += P.HIT_SHOVE_SPEED * uy
        q = self._p_q[p]
        x, y = (round(float(c), 3) for c in self.data.qpos[q:q + 2])
        self._events.append({"k": "hit", "s": shooter, "tgt": target, "dmg": P.DAMAGE, "x": x, "y": y})
        self._sensors.on_hit(shooter, target, x, y)

    def _check_end(self) -> None:
        dead = [h <= 0 for h in self.health]
        if all(dead):
            winner, reason = None, "draw"
        elif any(dead):
            winner, reason = (1 if dead[0] else 0), "ko"
        elif self.steps >= P.MATCH_STEPS:
            h0, h1 = self.health
            winner, reason = (None if h0 == h1 else (0 if h0 > h1 else 1)), "time"
        else:
            return
        self.done = True
        self._result = MatchResult(winner, reason, {
            "sides": [dict(self.stats[0]), dict(self.stats[1])],
            "health": list(self.health),
            "steps": self.steps,
        })
