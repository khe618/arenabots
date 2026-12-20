# Tanks guide

Environment `tanks` (Arenabots environment 1): two wheeled tanks with turrets fight in
a walled arena, simulated in MuJoCo. Read `arenabots guide` first for the general
workflow (new / run / eval / check / view). The numbers below are the environment's
settings for this version (the time budgets also arrive in `info["config"]` at
`reset`), and the templates' constants are copies of the same values.

## The match

- Arena: 8 x 8 m, walled, with 3-5 pairs of blocks placed point-symmetrically (the
  layout is fair to both sides and changes with the seed). Blocks stop sight and shots.
- The tanks spawn in opposite corners, about 9 m apart, facing each other.
- Each tank: a 0.5 m long, 0.4 m wide, 0.15 m tall chassis (that is the target: aim
  within about 0.2 m of its centre) with a turret on top and a 0.3 m barrel. Shells
  start just past the barrel tip, about 0.35 m from the turret centre.
- Length: 60 s at 20 Hz = 1200 steps. Your `act` is called once per step.
- Health: each tank starts with 100 health; each hit does 10 damage (10 hits to KO).
- Winning: a KO wins at once. At the time limit the tank with more health wins; equal
  health is a draw. Both tanks KO'd in the same step is a draw.
- Series alternate sides; on the ladder each placement plays several seeds.

## Actions: 4 floats, each in [-1, 1]

| Index | Meaning |
| --- | --- |
| 0 | left wheel torque (+ forward) |
| 1 | right wheel torque (+ forward) |
| 2 | turret turn torque (+ counter-clockwise, seen from above) |
| 3 | fire when > 0 |

- Differential drive: equal wheels drive straight; opposite wheels spin in place.
  Top speed is about 1.5 m/s; spinning in place turns about 6 rad/s.
- The turret turns up to about 7 rad/s (torque-driven, with a 0.1 s lag), faster than
  the chassis can spin: aim with the turret, steer with the wheels.
- Firing: a shell leaves the barrel at 14 m/s plus your tank's velocity and drops a
  little (low gravity). Your gun starts with 100 ammo and each shot costs 25 ammo; a shot
  is refused with less than that. Ammo refills 20 per second (up to 100); at most one shot
  per 0.4 s. Holding fire therefore gives a 4-shot burst, then about one shot every 1.25 s.
- A hit shoves the target back a little. Your own shells cannot hurt you.
- Malformed actions become the no-op `[0, 0, 0, 0]`; values outside [-1, 1] are clipped.

## Observations: a dict of 4 lists (35 numbers)

Flattened in this order (as `flatten_obs` in the `ppo` template does), the slots are:

- `self` [0:10]: `vx, vy` (your velocity in the chassis frame, +x forward, +y left),
  `yaw_rate`, `sin(yaw), cos(yaw)` (absolute heading), `turret_rel_angle` (turret vs
  chassis, rad), `turret_rate`, `ammo / 100` (1 = full), `health / 100`, `time_left / 60 s`.
- `enemy` [10:15]: `visible` (1 or 0), `rel_x, rel_y` (enemy position in the turret
  frame, +x along the barrel, m), `rel_vx, rel_vy`. All zero when not visible. The enemy
  is visible only inside a 30 degrees half-angle cone around the barrel, within 12 m,
  with a clear line of sight (blocks and walls hide it). Positions carry 0.05 m noise.
  `rel_vx, rel_vy` carry no added noise, but they are the instant relative velocity, which
  jumps on bumps, hit shoves and sharp turns of either tank: filter before trusting them.
- `lidar` [15:31]: 16 lidar rays of distance to walls and blocks (not tanks), ray k at
  k * 22.5 degrees counter-clockwise from the chassis heading (ray 0 straight ahead),
  capped at 6 m, 0.02 m noise.
- `events` [31:35]: `was_hit` (1 if you were hit), `hit_dir_sin, hit_dir_cos` (where
  the hit landed, chassis frame, 0 = front), `my_shot_hit` (1 if your shell hit).

All observations are 2 steps late (0.1 s): what you see is the state 2 steps late,
which matters when leading a moving target. Each event is reported exactly once.

## Time budget

- 1 ms per step on average: 1.2 s of thinking for the whole match. Going over forfeits.
- 50 ms hard limit for any single step: a slower step gets the no-op action.
- 2 s for loading `agent.py` and `reset`.
- The budget counts wall-clock time including the pipe round trip, so keep `act` to
  plain arithmetic: the house heuristic needs about 7 microseconds per step.

## House bots

- `house:random` wanders and fires at random; it never aims. Any real bot should beat it.
- `house:heuristic` tracks the enemy with odometry and dead reckoning, leads its
  shots, strafes at 2.5-4 m and uses the lidar to get around blocks. It beats random
  20-0 over 20 seeds. It is also the default template (`arenabots new mybot --env tanks`),
  so you can start from it and improve it.

## Strategy notes

- Search first: the enemy starts across the arena and is usually out of your cone.
  Sweep the turret, and remember where you last saw it.
- Lead your shots: a shell needs 0.4-0.7 s to cross the arena while a tank moves up to
  1.5 m/s, and your readings are 0.1 s old.
- Fire on aim, not constantly: ammo limits you to short bursts, and an empty gun cannot
  answer a duel.
- Use cover: blocks stop shells. A hit tells you the direction it came from.
- Keep moving: a stationary tank is easy to hit. In the dry run, strafing at full speed
  and flipping direction every few seconds beat both slower and random jinking.
- Aim tolerance as a distance, not an angle: fire when the predicted miss at the target
  is under about 0.25 m (angle < 0.25 m / range). A fixed 5-degree window wastes ammo at
  long range and hesitates at short range.
- Iterate against one house bot with `run mybot house:heuristic --seeds 40` (or `eval
  --house heuristic`), and confirm on fresh seeds with `--seed-start`.

## Training a policy (PPO)

    pip install torch --index-url https://download.pytorch.org/whl/cpu
    pip install -e "packages/arenabots-tanks[train]"
    python -m arenabots_tanks.train_ppo --steps 6000000 --out runs/ppo --envs 4 --opponents random --approach-bonus 0.05 --aim-bonus 0.001 --ent-coef 0.005
    python -m arenabots_tanks.train_ppo --resume runs/ppo/model.zip --steps 2000000 --out runs/ppo --envs 4 --opponents random --approach-bonus 0.05 --aim-bonus 0.001 --blind-fire-cost 0.002 --ent-coef 0 --lr 1e-4
    arenabots new mybot --env tanks --template ppo
    cp runs/ppo/policy.npz mybot/

- `arenabots_tanks.gym_env.TanksGymEnv` is a gymnasium environment for one tank against
  a house bot running in-process. Reward: (damage dealt - damage taken) / 100 per step,
  plus +1 / -1 / 0 at the end. `--approach-bonus`, `--aim-bonus` and `--blind-fire-cost`
  add training-only shaping; without them a fresh policy learns to sit still and spray.
- Expect the reference recipe (~55 min CPU) to beat `house:random` about 80% of the time
  but not `house:heuristic`: to win on the ladder, a well-tuned heuristic is the better start.
- The trained bot runs the network with numpy only (no torch on the ladder). See the
  template's README for details and the reference run's numbers.

## What `arenabots check` verifies

The bot directory is at most 20 MB, has an `agent.py` with an `Agent` class with
`reset` and `act`, and imports only the standard library, numpy, onnxruntime and its
own files. Then it plays one match against `house:random` and fails on a crash, a
forfeit, any step over 50 ms, or using more than 80% of the 1.2 s match budget.
