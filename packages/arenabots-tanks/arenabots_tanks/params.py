"""Every tunable number of the Tanks environment, in SI units (m, kg, s, rad).

Collision scheme (MuJoCo contype/conaffinity bitmasks; two geoms collide when
(contype1 & conaffinity2) or (contype2 & conaffinity1) is non-zero):

    bit 0 (1)  static world: floor, walls, blocks
    bit 1 (2)  tank parts: chassis, wheels, casters, turret, barrel
    bit 2 (4)  live projectiles

    world      contype=1  conaffinity=2|4   (never collides with itself)
    tank       contype=2  conaffinity=1|2|4 (hits world, other tank, projectiles)
    projectile contype=4  conaffinity=1|2   (projectiles never hit each other)
    parked     contype=0  conaffinity=0     (collides with nothing)

Geom groups (the `group` attribute, used as the `geomgroup` filter of
mujoco.mj_ray): lidar uses GROUP_WORLD only, so rays skip tanks and
projectiles; line of sight uses GROUP_WORLD + GROUP_TANK (with the observer's
own bodies excluded); the floor sits alone in GROUP_FLOOR.
"""

import math

# --- simulation -------------------------------------------------------------
TIMESTEP = 0.005  # physics step, s
CONTROL_HZ = 20
SUBSTEPS = 10  # physics steps per control step (TIMESTEP * SUBSTEPS = 1/CONTROL_HZ)
GRAVITY = 9.81

# --- arena ------------------------------------------------------------------
ARENA_SIZE = 8.0  # interior side length, m (walls on x, y = +-ARENA_SIZE/2)
WALL_HEIGHT = 0.6
WALL_THICKNESS = 0.1
FLOOR_FRICTION = 0.8

# --- layout generator -------------------------------------------------------
SPAWN_INSET = 0.8  # spawn distance from each wall, m
BLOCK_PAIRS_MIN = 3
BLOCK_PAIRS_MAX = 5
BLOCK_HALF_MIN = 0.15  # block half-extent range, m
BLOCK_HALF_MAX = 0.6
BLOCK_HEIGHT = 0.5  # tall enough to stop sight and shots over a tank
BLOCK_WALL_MARGIN = 0.4  # min clearance between a block and a wall
BLOCK_MIN_GAP = 0.4  # min clearance between two blocks (incl. its mirror)
SPAWN_CLEARANCE = 1.2  # min distance from a spawn point to any block (>= 1.0)
LAYOUT_DECIMALS = 2  # block numbers are rounded to centimetres
LAYOUT_MAX_TRIES = 2000

# --- chassis ----------------------------------------------------------------
CHASSIS_SIZE = (0.5, 0.4, 0.15)  # length x width x height, m
CHASSIS_MASS = 6.0
CHASSIS_FRICTION = 0.4  # chassis-on-world sliding friction (ramming, walls)

# --- drive wheels (spheres on hinges, at the chassis centre line) ------------
WHEEL_RADIUS = 0.08
WHEEL_MASS = 0.3
WHEEL_TRACK = 0.48  # distance between left and right wheel centres, m
WHEEL_Z = -0.03  # wheel centre height in the chassis frame, m
WHEEL_FRICTION = 1.0
WHEEL_DAMPING = 0.15  # joint damping, N m s / rad: sets top speed with the torque
WHEEL_TORQUE = 2.8  # max motor torque per wheel at ctrl = +-1, N m
# top speed ~= WHEEL_TORQUE / WHEEL_DAMPING * WHEEL_RADIUS ~= 1.5 m/s

# --- casters (frictionless spheres on the chassis, front and back) -----------
CASTER_RADIUS = 0.035
CASTER_OFFSET = 0.2  # +-x in the chassis frame, m
CASTER_MASS = 0.05

# --- turret -----------------------------------------------------------------
TURRET_RADIUS = 0.13
TURRET_HEIGHT = 0.08
TURRET_MASS = 1.0
TURRET_YAW_INERTIA = 0.02  # kg m^2 about the yaw axis
TURRET_DAMPING = 0.2  # N m s / rad; time constant = inertia / damping = 0.1 s
TURRET_TORQUE = 0.5  # N m at ctrl = +-1; full rate = torque / damping = 2.5 rad/s
BARREL_LENGTH = 0.3
BARREL_RADIUS = 0.02

# --- projectiles ------------------------------------------------------------
PROJECTILES_PER_TANK = 6
PROJECTILE_RADIUS = 0.03
PROJECTILE_MASS = 0.1
PARK_Z = -10.0  # parked projectiles float here (gravcomp=1, no contacts)
PARK_SPACING = 0.5  # x/y spacing between parked projectiles, m

# --- collision bits and geom groups (see module docstring) -------------------
BIT_WORLD = 1
BIT_TANK = 2
BIT_PROJ = 4
GROUP_FLOOR = 0
GROUP_WORLD = 1
GROUP_TANK = 2
GROUP_PROJ = 3

# --- derived ----------------------------------------------------------------
CHASSIS_Z = WHEEL_RADIUS - WHEEL_Z  # chassis centre height at rest on flat floor
TOP_SPEED = WHEEL_TORQUE / WHEEL_DAMPING * WHEEL_RADIUS
TURRET_MAX_RATE = TURRET_TORQUE / TURRET_DAMPING
assert math.isclose(TIMESTEP * SUBSTEPS, 1.0 / CONTROL_HZ)
