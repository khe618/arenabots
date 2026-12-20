"""What a Tanks bot sees: own state, enemy cone + line of sight, lidar ring, events.

Observation (all plain floats, JSON-ready):

    self    [vx, vy, yaw_rate, sin(yaw), cos(yaw), turret_rel_angle, turret_rate,
             ammo/AMMO_MAX, hp/HEALTH_MAX, time_left/match_length]
            vx, vy in the chassis frame (+x forward, +y left).
    enemy   [visible, rel_x, rel_y, rel_vx, rel_vy] in the turret frame (+x along
            the barrel), all zero when not visible. Visible iff the enemy chassis
            centre is within CONE_HALF_ANGLE of the turret direction, within
            SENSOR_RANGE, and a ray from the turret centre to the enemy turret
            centre (walls, blocks and tanks; the observer's turret body
            excluded) hits the enemy first. POS_NOISE_STD noise on rel_x, rel_y.
    lidar   LIDAR_RAYS horizontal ranges from the chassis centre, ray k at
            k * 2pi / LIDAR_RAYS counter-clockwise from the chassis heading
            (ray 0 = straight ahead), against walls and blocks only (GROUP_WORLD),
            capped at LIDAR_MAX, LIDAR_NOISE_STD noise, clipped to [0, LIDAR_MAX].
    events  [was_hit, hit_dir_sin, hit_dir_cos, my_shot_hit] since the last
            observation. hit_dir is the bearing of the impact point from the
            chassis centre in the chassis frame (0 = front); with several hits,
            the last one's.

Timing. A snapshot of the state is taken once per control step per side, lazily:
on the first observe() of that step, or at the start of step() if nobody asked.
observe() at step n returns snapshot max(0, n - SENSOR_DELAY_STEPS); the events
of step n-1 -> n are attached to snapshot n, so an event is reported exactly once,
SENSOR_DELAY_STEPS steps after it happened, even if observe() was skipped. A
second observe() in the same step returns the same readings with zero events.

Noise comes from numpy PCG64(seed * 2 + side), one generator per side, drawn
when a snapshot is taken (a fixed number of draws per snapshot), so readings
depend only on seed, actions and the step, not on how often observe() is called.
"""

from __future__ import annotations

import math

import mujoco
import numpy as np

from . import params as P


def _wrap(a: float) -> float:
    return (a + math.pi) % (2 * math.pi) - math.pi


class Sensors:
    def __init__(self, match):
        self.match = match
        m = match.model
        self.rng = [np.random.Generator(np.random.PCG64(match.seed * 2 + s)) for s in (0, 1)]
        self._snaps: list[dict[int, tuple]] = [{}, {}]  # step -> (self, enemy, lidar)
        self._events: list[dict[int, list[float]]] = [{}, {}]  # step -> events (non-zero only)
        self._acc = [[0.0] * 4, [0.0] * 4]  # events of the step in progress

        self._turret_body = [m.body(f"turret{s}").id for s in (0, 1)]
        self._turret_v = [int(m.jnt_dofadr[m.joint(f"tank{s}_turret").id]) for s in (0, 1)]
        g = np.zeros(6, dtype=np.uint8)
        g[P.GROUP_WORLD] = 1
        self._lidar_groups = g
        g = g.copy()
        g[P.GROUP_TANK] = 1
        self._los_groups = g
        ang = np.arange(P.LIDAR_RAYS) * (2 * math.pi / P.LIDAR_RAYS)
        self._ray_c, self._ray_s = np.cos(ang), np.sin(ang)
        self._vec = np.zeros(3 * P.LIDAR_RAYS)
        self._gid = np.zeros(P.LIDAR_RAYS, dtype=np.int32)
        self._dist = np.zeros(P.LIDAR_RAYS)
        self._gid1 = np.zeros(1, dtype=np.int32)
        # numpy views into MjData (its buffers never move), cached: each attribute
        # access on MjData builds a new view
        d = match.data
        self._qpos, self._qvel = d.qpos, d.qvel
        self._xpos, self._xmat = d.xpos, d.xmat

    # --- called by TanksMatch -------------------------------------------------
    def on_hit(self, shooter: int, target: int, x: float, y: float) -> None:
        m = self.match
        c = m.data.xpos[m._tank_body[target]]
        bearing = math.atan2(y - c[1], x - c[0]) - m._chassis_yaw(target)
        self._acc[target][:3] = [1.0, math.sin(bearing), math.cos(bearing)]
        self._acc[shooter][3] = 1.0

    def ensure(self, side: int, n: int) -> None:
        """Take snapshot n of `side` if it is not taken yet (n == match.steps)."""
        if n in self._snaps[side]:
            return
        self._snaps[side][n] = self._take(side)
        self._snaps[side].pop(n - P.SENSOR_DELAY_STEPS - 1, None)
        acc = self._acc[side]
        if any(acc):
            self._events[side][n] = acc
            self._acc[side] = [0.0] * 4

    def retake(self, n: int) -> None:
        """Drop snapshot n (the state was teleported by a test hook); events are kept."""
        for s in (0, 1):
            self._snaps[s].pop(n, None)

    def observe(self, side: int) -> dict:
        n = self.match.steps
        self.ensure(side, n)
        k = max(0, n - P.SENSOR_DELAY_STEPS)
        own, enemy, lidar = self._snaps[side][k]
        events = [0.0] * 4
        store = self._events[side]
        for i in sorted(i for i in store if i <= k):  # each stored event is handed out once
            ev = store.pop(i)
            if ev[0]:
                events[:3] = ev[:3]
            events[3] = max(events[3], ev[3])
        return {"self": list(own), "enemy": list(enemy), "lidar": list(lidar), "events": events}

    # --- one snapshot -----------------------------------------------------------
    def _take(self, s: int) -> tuple:
        m = self.match
        e = 1 - s
        qpos, qvel, xpos, xmat = self._qpos, self._qvel, self._xpos, self._xmat
        noise = self.rng[s].standard_normal(2 + P.LIDAR_RAYS).tolist()

        # self
        fv = m._free_v[s]
        vxw, vyw, _, _, _, wz = qvel[fv:fv + 6].tolist()
        yaw = m._chassis_yaw(s)
        cy, sy = math.cos(yaw), math.sin(yaw)
        time_left = max(0, P.MATCH_STEPS - m.steps) / P.MATCH_STEPS
        own = (
            cy * vxw + sy * vyw, -sy * vxw + cy * vyw, wz, sy, cy,
            _wrap(float(qpos[m._turret_q[s]])), float(qvel[self._turret_v[s]]),
            m.ammo[s] / P.AMMO_MAX, max(0.0, m.health[s]) / P.HEALTH_MAX, float(time_left),
        )

        # enemy: cone, range, line of sight
        enemy = (0.0, 0.0, 0.0, 0.0, 0.0)
        tb = self._turret_body[s]
        origin = xpos[tb]
        ox, oy, _ = origin.tolist()
        a = math.atan2(xmat[tb, 3], xmat[tb, 0])  # turret +x axis = first column of xmat
        ex, ey, _ = xpos[m._tank_body[e]].tolist()
        dx, dy = ex - ox, ey - oy
        if (math.hypot(dx, dy) <= P.SENSOR_RANGE
                and abs(_wrap(math.atan2(dy, dx) - a)) <= P.CONE_HALF_ANGLE):
            mujoco.mj_ray(m.model, m.data, origin, xpos[self._turret_body[e]] - origin,
                          self._los_groups, 1, tb, self._gid1)
            gid = int(self._gid1[0])
            if gid >= 0 and m._tank_of_geom[gid] == e:
                ca, sa = math.cos(a), math.sin(a)
                ev = m._free_v[e]
                evx, evy = qvel[ev:ev + 2].tolist()
                rvx, rvy = evx - vxw, evy - vyw
                enemy = (
                    1.0,
                    ca * dx + sa * dy + noise[0] * P.POS_NOISE_STD,
                    -sa * dx + ca * dy + noise[1] * P.POS_NOISE_STD,
                    ca * rvx + sa * rvy,
                    -sa * rvx + ca * rvy,
                )

        # lidar: walls and blocks only
        vec = self._vec
        vec[0::3] = cy * self._ray_c - sy * self._ray_s  # ray directions rotated by yaw
        vec[1::3] = sy * self._ray_c + cy * self._ray_s
        dist = self._dist
        mujoco.mj_multiRay(m.model, m.data, xpos[m._tank_body[s]], vec, self._lidar_groups, 1,
                           -1, self._gid, dist, None, P.LIDAR_RAYS, P.LIDAR_MAX)
        std, top = P.LIDAR_NOISE_STD, P.LIDAR_MAX
        lidar = tuple(min(top, max(0.0, (top if r < 0 else r) + n * std))
                      for r, n in zip(dist.tolist(), noise[2:]))
        return own, enemy, lidar
