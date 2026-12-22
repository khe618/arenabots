"""YOUR BOT. Start here: edit this file, then `arenabots check . --env tanks` and `arenabots eval . --env tanks`.

How a bot works
- The referee imports this file and creates ONE `Agent`. It calls `reset(info)` once, then
  `act(obs)` every control step (20 Hz, 1200 steps per match) and expects an action back:
  `[left_wheel, right_wheel, turret_turn, fire]`, each in [-1, 1] (fire > 0 shoots).
- `info` has your `side`, the environment's `config` and `action_size`. It never has the seed.
- `obs` is a dict of numbers about your tank (`self`), the enemy if visible (`enemy`),
  a distance ring (`lidar`) and hit notifications (`events`). See the environment GUIDE.
- Time budget: about 1 ms per step on average (1.2 s per match). Going over forfeits the match,
  and one step over 50 ms gets a no-op. Keep `act` cheap.
- Imports: only the standard library, numpy and onnxruntime (or files next to this one).
- `print()` is safe: output goes to a log file, not to the referee.

Below is a working bot (the house "heuristic"). Read it, change numbers, replace parts.

----- original description -----
House bot "heuristic": tracks, leads, strafes. Standard library only.

What it does each control step (20 Hz):
- Odometry: integrates its own velocity into a private (x, y) frame whose axes are
  the world's (it knows its absolute heading) and whose origin is where it started.
- Tracking: when the enemy is in its turret cone it stores the enemy's position and
  velocity in that frame; while hidden it dead-reckons them, letting the velocity
  decay (the enemy will not drive straight forever).
- Aiming: turns the turret toward the predicted intercept point. A shot leaves at
  MUZZLE_SPEED along the barrel plus the shooter's velocity, so in the shooter's frame
  it meets the enemy where rel + v_rel * t lies MUZZLE_SPEED * t away; t is found by
  fixed-point iteration, plus the sensor delay the readings are late by.
- Firing: when the aim error is under 5 degrees, ammo >= 25 (enough for a shot) and the enemy was seen
  in the last few steps.
- Driving: closes to / backs off to 2.5-4 m, strafes perpendicular when in range
  (reversing every few seconds or when blocked). The lidar ring steers it: if the
  way to its goal is blocked it takes the most open ray nearest the goal, veers off
  anything rubbing its side, and backs out when it has made no progress for 1.5 s.
  It drives backwards rather than turning around when that is shorter.
- Searching: the first guess is the opposite spawn (spawns face each other 9 m
  apart). After 1.5 s without a sighting it sweeps the turret around the estimate and
  drives to it; on reaching a stale estimate it explores along the longest lidar ray.
  A hit on itself snaps the turret to the direction the shot came from.

The environment's constants are duplicated below (bots cannot import the env package).
"""
import math

# --- the environment's settings (see `arenabots guide --env tanks`) -------------------
DT = 1.0 / 20  # control step, s
MUZZLE_SPEED = 14.0  # m/s
SENSOR_DELAY_S = 2 * DT  # readings are this old
TURRET_MAX_RATE = 7.0  # rad/s at command 1
LIDAR_RAYS = 16

# --- behaviour ------------------------------------------------------------------------
NEAR, FAR = 2.5, 4.0  # preferred range band, m
AIM_TOL = math.radians(5)
AMMO_GATE = 0.25  # ammo / AMMO_MAX: one shot costs 25 of 100
FRESH_S = 0.25  # fire only at an enemy seen this recently
SEARCH_AFTER_S = 1.5
AIM_GAIN = 6.0  # 1/s: turret world-rate command per radian of error
VEL_DECAY = 0.9  # per step, of the dead-reckoned enemy velocity while hidden
STRAFE_FLIP_S = 2.5
CLEAR_NEED = 0.8  # m of free lidar range wanted in the direction of travel
SPAWN_GAP = 9.05  # m: spawns face each other this far apart (the first guess at the enemy)
RAY_STEP = 2 * math.pi / LIDAR_RAYS
SIDE_NEED = 0.45  # m from the chassis centre to anything beside it
LATENCY_S = SENSOR_DELAY_S + DT  # the delay plus the step the command takes to act

_RAY_C = [math.cos(k * 2 * math.pi / LIDAR_RAYS) for k in range(LIDAR_RAYS)]
_RAY_S = [math.sin(k * 2 * math.pi / LIDAR_RAYS) for k in range(LIDAR_RAYS)]


def _wrap(a):
    return (a + math.pi) % (2 * math.pi) - math.pi


def _clip(v, lo=-1.0, hi=1.0):
    return lo if v < lo else hi if v > hi else v


class Agent:
    def reset(self, info):
        # Called once per match: set up all per-match state here.
        self.side = int(info.get("side", 0))
        self.x = self.y = 0.0  # odometry (world-aligned axes, start = origin)
        self.ex = self.ey = None  # enemy estimate in the same frame
        self.evx = self.evy = 0.0
        self.t = 0.0
        self.seen_t = -1e9
        self.strafe = 1.0 if self.side == 0 else -1.0
        self.flip_t = 0.0
        self.look = None  # world angle to search toward after being hit
        self.check_t, self.check_x, self.check_y = 1.5, 0.0, 0.0
        self.unstick_until = -1.0

    def act(self, obs):
        # Called every step: read `obs`, return [left, right, turret, fire].
        s = obs["self"]
        vx_b, vy_b, wz, sy, cy, tur, tur_rate, ammo = s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]
        yaw = math.atan2(sy, cy)
        # own velocity, world axes
        vx = cy * vx_b - sy * vy_b
        vy = sy * vx_b + cy * vy_b
        self.x += vx * DT
        self.y += vy * DT
        self.t += DT
        t = self.t

        tur_w = yaw + tur  # turret world angle at the (delayed) reading
        if self.ex is None:  # first step: the enemy spawned straight ahead
            self.ex, self.ey = self.x + SPAWN_GAP * cy, self.y + SPAWN_GAP * sy
        e = obs["enemy"]
        if e[0] > 0.5:
            ca, sa = math.cos(tur_w), math.sin(tur_w)
            rx, ry = ca * e[1] - sa * e[2], sa * e[1] + ca * e[2]
            rvx, rvy = ca * e[3] - sa * e[4], sa * e[3] + ca * e[4]
            self.ex, self.ey = self.x + rx, self.y + ry
            self.evx, self.evy = rvx + vx, rvy + vy
            self.seen_t = t
            self.look = None
        else:
            self.ex += self.evx * DT
            self.ey += self.evy * DT
            self.evx *= VEL_DECAY
            self.evy *= VEL_DECAY

        ev = obs["events"]
        if ev[0] > 0.5:  # hit: the shot came from roughly the impact bearing
            self.look = yaw + math.atan2(ev[1], ev[2])

        fresh = t - self.seen_t <= FRESH_S
        lost = t - self.seen_t > SEARCH_AFTER_S

        # --- turret ---------------------------------------------------------------------
        tur_now = tur_w + (wz + tur_rate) * SENSOR_DELAY_S  # extrapolated to now
        fire = 0.0
        if self.look is not None:  # just hit from out of sight: turn to the shooter
            err = _wrap(self.look - tur_now)
            turret = _clip((AIM_GAIN * err - wz) / TURRET_MAX_RATE)
            if abs(err) < 0.2:
                self.look = None
        else:
            rx, ry = self.ex - self.x, self.ey - self.y
            rvx, rvy = self.evx - vx, self.evy - vy
            # intercept in the shooter's frame, measured from the delayed reading
            lead = LATENCY_S
            for _ in range(3):
                ax, ay = rx + rvx * lead, ry + rvy * lead
                lead = LATENCY_S + math.hypot(ax, ay) / MUZZLE_SPEED
            ax, ay = rx + rvx * lead, ry + rvy * lead
            want = math.atan2(ay, ax)
            d2 = ax * ax + ay * ay
            w_aim = (ax * rvy - ay * rvx) / d2 if d2 > 1e-6 else 0.0
            err = _wrap(want - tur_now)
            if lost:  # stale: sweep around the estimate instead of staring at it
                err = _wrap(want + 1.2 * math.sin(2.5 * t) - tur_now)
            turret = _clip((AIM_GAIN * err + w_aim - wz) / TURRET_MAX_RATE)
            if fresh and abs(err) < AIM_TOL and ammo >= AMMO_GATE:
                fire = 1.0

        # --- drive ----------------------------------------------------------------------
        lidar = obs["lidar"]
        rx, ry = self.ex - self.x, self.ey - self.y
        dist = math.hypot(rx, ry) or 1e-6
        if lost and dist < 1.0:  # reached a stale estimate: explore the most open way
            k = max(range(LIDAR_RAYS), key=lambda i: lidar[i])
            a = yaw + k * 2 * math.pi / LIDAR_RAYS
            self.ex, self.ey = self.x + 3.0 * math.cos(a), self.y + 3.0 * math.sin(a)
            self.evx = self.evy = 0.0
            rx, ry = self.ex - self.x, self.ey - self.y
            dist = 3.0
        ux, uy = rx / dist, ry / dist
        strafing = False
        if lost:
            goal, speed, reach = math.atan2(uy, ux), 0.8, dist  # go find it
        elif dist > FAR:
            goal, speed, reach = math.atan2(uy, ux), 1.0, dist - FAR + 0.5
        elif dist < NEAR:
            goal, speed, reach = math.atan2(-uy, -ux), 0.8, NEAR - dist + 0.5
        else:
            if t - self.flip_t > STRAFE_FLIP_S:
                self.strafe = -self.strafe
                self.flip_t = t
            goal, speed, reach = math.atan2(ux * self.strafe, -uy * self.strafe), 0.9, 1.0
            strafing = True
        # obstacle avoidance on the lidar ring (rays in the chassis frame)
        clear = [min(lidar[k], 1.3 * lidar[k - 1], 1.3 * lidar[(k + 1) % LIDAR_RAYS])
                 for k in range(LIDAR_RAYS)]
        g_rel = _wrap(goal - yaw)
        kg = int(round(g_rel / RAY_STEP)) % LIDAR_RAYS
        if clear[kg] < min(reach, CLEAR_NEED):
            if strafing and t - self.flip_t > 0.5:  # strafing into something: go the other way
                self.strafe = -self.strafe
                self.flip_t = t
                g_rel = _wrap(g_rel + math.pi)
                kg = (kg + LIDAR_RAYS // 2) % LIDAR_RAYS
            if clear[kg] < min(reach, CLEAR_NEED):
                best, best_s = kg, -1e9
                for k in range(LIDAR_RAYS):
                    if clear[k] < CLEAR_NEED:
                        continue
                    s_k = min(clear[k], 2.5) - 1.5 * abs(_wrap(k * RAY_STEP - g_rel))
                    if s_k > best_s:
                        best, best_s = k, s_k
                g_rel = _wrap(best * RAY_STEP)
        # unstick: under 15 cm of progress in 1.5 s while trying to drive -> back off and turn
        if t >= self.check_t:
            if (t >= self.unstick_until
                    and math.hypot(self.x - self.check_x, self.y - self.check_y) < 0.15):
                self.unstick_until = t + 0.7
            self.check_t, self.check_x, self.check_y = t + 1.5, self.x, self.y
        # rubbing along something (the wheels stick out 12 cm past the chassis): veer off
        left_gap, right_gap = min(lidar[3], lidar[4], lidar[5]), min(lidar[11], lidar[12], lidar[13])
        if min(left_gap, right_gap) < SIDE_NEED:
            veer = 0.5 if right_gap < left_gap else -0.5
            g_rel = _wrap(g_rel + (veer if abs(g_rel) <= math.pi / 2 else -veer))
        heading_err = g_rel
        direction = 1.0
        if abs(heading_err) > math.pi / 2:  # cheaper to reverse than to turn around
            direction = -1.0
            heading_err = _wrap(heading_err + math.pi)
        if t < self.unstick_until:
            # back out, turning the nose toward the more open side
            front_left, front_right = lidar[2], lidar[LIDAR_RAYS - 2]
            direction, heading_err = -1.0, (0.6 if front_left > front_right else -0.6)
        turn = _clip(2.0 * heading_err)
        fwd = direction * speed * max(0.0, math.cos(heading_err))
        left = _clip(fwd - turn)
        right = _clip(fwd + turn)
        return [left, right, turret, fire]
