# Arenabots Phase 1 (local: SDK, Tanks, CLI, viewer) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A player (or coding agent) can `pip install -e` two packages, scaffold a Tanks bot, run matches against house bots, check it against the time budget, train a PPO policy on CPU, and watch any match as a 3D replay in the browser — all locally.

**Architecture:** Monorepo. `packages/arenabots` is the generic platform SDK + CLI (environment contract, bot hosting over pipes, referee, replay files, the static viewer shell) and knows nothing about tanks. `packages/arenabots-tanks` is environment 1 (MuJoCo sim, rules, sensors, Gym env, house bots, PPO example, the viewer's tanks scene) and registers itself through a Python entry point. Phase 2 (site, DB, Sandbox runner, ladder) and phase 3 (launch) get their own plans.

**Tech Stack:** Python ≥3.11, numpy, MuJoCo ≥3.2 (python bindings), Gymnasium ≥1.0, pytest; optional training extra: stable-baselines3 + torch (CPU). Viewer: plain ES modules + three.js r170 vendored (no bundler), tested with `node --test`.

**Spec:** `docs/superpowers/specs/2026-11-21-arenabots-design.md`

## Global Constraints

- No Tanks-specific names, imports or logic anywhere in `packages/arenabots/` (spec §2 anti-goal, §10). A test enforces this (Task 1).
- `arenabots` runtime deps: numpy only. `arenabots-tanks` runtime deps: arenabots, numpy, mujoco, gymnasium. Training deps only under the `[train]` extra.
- Submitted bots may import only the Python standard library, `numpy` and `onnxruntime` (spec §5.2). Bot dir size cap: **20 MB**.
- Bot interface: `agent.py` defining class `Agent` with `reset(self, info: dict) -> None` and `act(self, obs: dict) -> list[float]` (spec §5.2).
- Tanks match: **60 s**, control **20 Hz** → **1200 steps**; health **100**; equal health at time-out is a draw (spec §4.4–4.5).
- Time budget (Tanks): average **1 ms** per step per bot → per-match total **1.2 s** per bot; reset/first-step allowance **2 s**; a single step past **50 ms** gets the no-op action; exceeding the per-match total or crashing forfeits the match (spec §4.6).
- Deterministic: same (env version, seed, actions) → same result and same replay frames on the same platform (spec §3, §6).
- Ladder seeds are not derivable by bots: the referee never passes the seed to a bot (`info` carries side and config only).
- Sim cost target: one Tanks match with two no-op bots runs in **≤ 0.5 s** CPU on the dev laptop (budget headroom for spec §8 constraints).
- Replay target size **≤ 300 KB** gzipped per match (spec §7).
- All CLI commands are non-interactive and accept `--json` for machine-readable output (spec §5.1).
- Windows dev machine, Linux in the sandbox later: use `subprocess` + threads, never `select` on pipes or POSIX-only signals.
- Commits end with the session's `Co-Authored-By` trailer.

## Review Focus

1. A bot that `print()`s while debugging must not corrupt the referee protocol; its output goes to its log (Task 2).
2. A bot that hangs in `__init__`, `reset` or `act` (infinite loop) is cut off at its budget, forfeits, and leaves no orphan process (Task 2, Task 3).
3. A bot returning a malformed action (wrong length, NaN/inf, out of range, `None`, a string) gets the no-op (NaN) or a clamped action (range) — never a referee crash (Task 3, Task 6).
4. A bot loading weights by a path relative to its own directory works however the CLI was invoked (cwd = bot dir) (Task 2).
5. Both tanks reaching zero health in the same step, or both bots forfeiting, is a draw, not a crash or a win for side 0 (Task 3, Task 5).

---

## File Structure

```
arenabots/
  AGENTS.md  CLAUDE.md  README.md  .gitignore
  packages/
    arenabots/
      pyproject.toml
      arenabots/
        __init__.py
        contract.py        # MatchConfig, MatchResult, Environment / Match protocols
        registry.py        # entry-point discovery ("arenabots.envs") + register()
        replay.py          # write_replay / read_replay (gzip JSON)
        protocol.py        # JSON-lines messages between referee and bot host
        bot_host.py        # `python -m arenabots.bot_host <dir>`: loads agent.py, serves steps
        bot_proc.py        # BotProcess: spawn, reader thread, timed request, kill
        referee.py         # run_match / run_series (generic loop, budgets, forfeits)
        botref.py          # resolve "house:<name>" or a path to a bot dir
        checks.py          # static checks: size cap, agent.py shape, import allowlist
        cli.py             # arenabots new/run/eval/check/view
        viewer/            # static viewer shell (served by `view`, reused by the site in phase 2)
          index.html  player.js  timeline.js  style.css  vendor/three.module.min.js
      tests/
        dummy_env.py       # tiny non-tanks env used by every SDK test
        bots/              # fixture bots: good, slow, hang_init, crash, prints, bad_action, relpath
        test_*.py
    arenabots-tanks/
      pyproject.toml
      arenabots_tanks/
        __init__.py        # ENV = TanksEnvironment()
        params.py          # every tunable number (sizes, masses, damage, heat, noise, cone...)
        arena.py           # generate_layout(seed) -> Layout
        model.py           # build_mjcf(layout) -> str
        game.py            # TanksMatch: physics stepping, firing, projectiles, damage, end
        sensors.py         # observe(side) incl. cone+LOS, lidar, noise, delay, events
        gym_env.py         # TanksGymEnv(opponent=...)
        house/random_bot/agent.py  house/heuristic/agent.py
        templates/         # `arenabots new` templates: heuristic, ppo
        train_ppo.py       # SB3 PPO trainer + export_npz
        viewer/scene.js    # three.js scene for the tanks replay schema
        GUIDE.md           # the agent guide for Tanks
      tests/test_*.py
  viewer-tests/            # node --test files for viewer/*.js pure logic
```

---

### Task 1: Repo scaffold, environment contract, registry, replay files

**Files:**
- Create: `AGENTS.md`, `CLAUDE.md` (`@./AGENTS.md`), `README.md`, `.gitignore`, `packages/arenabots/pyproject.toml`, `packages/arenabots/arenabots/{__init__,contract,registry,replay}.py`, `packages/arenabots/tests/{dummy_env.py,test_contract.py,test_replay.py,test_no_env_leak.py}`
- Create venv: `.venv` at repo root (git-ignored)

**Interfaces:**
- Produces:
  - `@dataclass(frozen=True) MatchConfig(steps: int, control_hz: int, step_budget_s: float, match_budget_s: float, reset_budget_s: float, step_hard_limit_s: float, series_len: int)`
  - `@dataclass MatchResult(winner: int | None, reason: str, stats: dict)`; `reason` ∈ `"ko" | "time" | "forfeit" | "double_forfeit" | "draw"`.
  - `class Match(Protocol)`: `observe(side: int) -> dict` (JSON-able), `step(actions: list[list[float]]) -> None`, `done: bool`, `result() -> MatchResult`, `frame() -> dict` (render state after the last step), `header() -> dict` (static scene, e.g. layout).
  - `class Environment(Protocol)`: `name: str`, `version: str`, `replay_schema: str`, `config: MatchConfig`, `action_size: int`, `noop_action: list[float]`, `new_match(seed: int) -> Match`, `sanitize_action(raw) -> list[float] | None` (None = malformed → no-op), `house_bots: dict[str, Path]`, `templates: dict[str, Path]`, `viewer_scene: Path | None`, `guide: Path | None`.
  - `registry.get_env(name) -> Environment`, `registry.available() -> list[str]`, `registry.register(env)` (for tests). Discovery: `importlib.metadata.entry_points(group="arenabots.envs")`, each entry point loads an `Environment` object.
  - `replay.write_replay(path, header: dict, frames: list[dict], result: MatchResult, meta: dict) -> None`; `replay.read_replay(path) -> dict`. File = gzip JSON `{"format": "arenabots.replay/1", "meta": {...}, "header": ..., "frames": ..., "result": ...}`. Floats rounded to 3 decimals on write.

- [ ] **Step 1:** Scaffold: `python -m venv .venv`, `pyproject.toml` (setuptools, package-data includes `viewer/**`), `pip install -e packages/arenabots pytest`. `.gitignore`: `.venv/`, `__pycache__/`, `*.egg-info/`, `out/`, `runs/`.
- [ ] **Step 2: Write failing tests**
  - `test_contract.py::test_dummy_env_registers_and_plays` — `register(DummyEnv())`; `get_env("dummy").new_match(1)` steps `config.steps` times with noop actions, `done` is True, `result().reason == "time"`.
  - `test_replay.py::test_roundtrip_rounds_floats` — write frames `[{"x": 1.23456}]`, read back `1.235`; meta/header/result preserved; file starts with gzip magic.
  - `test_replay.py::test_unknown_format_rejected` — a gzip JSON with `"format": "other"` → `ValueError`.
  - `test_no_env_leak.py::test_sdk_has_no_env_names` — no file under `packages/arenabots/arenabots/` contains `tank` (case-insensitive).
- [ ] **Step 3:** Run `.venv/Scripts/python -m pytest packages/arenabots -q` → fail (imports missing).
- [ ] **Step 4:** Implement `contract.py`, `registry.py`, `replay.py`; `tests/dummy_env.py` = a 2-player "counter" env (each side adds `action[0]` to its score, 20 steps, higher score wins at time; `config` with 20 steps and generous budgets).
- [ ] **Step 5:** Tests pass. Write `AGENTS.md` (what this repo is, the two packages, commands: venv, pytest, CLI; constraint "no env names in the SDK"; little-memory machine note: one server at a time).
- [ ] **Step 6:** Commit `feat(sdk): environment contract, registry and replay files`.

### Task 2: Bot host and bot process (pipes, budgets, isolation of stdout)

**Files:**
- Create: `packages/arenabots/arenabots/{protocol,bot_host,bot_proc}.py`, `packages/arenabots/tests/bots/{good,slow,hang_init,crash_act,prints,relpath}/agent.py` (+ `relpath/weights.txt`), `packages/arenabots/tests/test_bot_proc.py`

**Interfaces:**
- Consumes: none from Task 1 beyond package layout.
- Produces:
  - Wire format (`protocol.py`): one JSON object per line. Referee → host: `{"t":"reset","info":{...}}`, `{"t":"act","i":<step>,"obs":{...}}`, `{"t":"bye"}`. Host → referee: `{"t":"ready"}`, `{"t":"action","i":<step>,"a":[...]}`, `{"t":"error","where":"init|reset|act","msg":"..."}`.
  - `bot_host`: `python -m arenabots.bot_host <bot_dir>`: saves the real stdout fd for the protocol, then points `sys.stdout` at `sys.stderr` before importing `agent.py`; `os.chdir(bot_dir)` and puts bot_dir first on `sys.path`; instantiates `Agent()`; loops on messages. Exceptions become `error` messages (host then exits).
  - `class BotProcess`: `__init__(bot_dir: Path, log_path: Path | None)`, `start_and_reset(info: dict, budget_s: float) -> bool` (False = failed/timeout), `act(step: int, obs: dict, hard_limit_s: float) -> tuple[list | None, float]` (action or None on timeout/garbage, elapsed wall seconds), `alive -> bool`, `close()` (sends bye, waits 1 s, then kills; idempotent; also via context manager). A reader thread parses stdout lines into a queue; replies whose `i` is not the current step are discarded; non-JSON lines are discarded. stderr goes to `log_path` (or DEVNULL), truncated at 1 MB.

- [ ] **Step 1: Write failing tests** (`test_bot_proc.py`)
  - `test_good_bot_round_trip` — `good` returns `[0.5]`; `start_and_reset` True; `act(0, {...}, 1.0)` → `([0.5], elapsed)` with `elapsed < 0.2`.
  - `test_prints_do_not_corrupt_protocol` — `prints` calls `print("debug", obs)` in `__init__`, `reset`, `act`; actions still arrive; the printed text is in the log file.
  - `test_hang_in_init_times_out_and_is_killed` — `hang_init` loops forever in `__init__`; `start_and_reset(info, 0.5)` returns False within 1.5 s; after `close()`, the child pid no longer exists.
  - `test_slow_step_returns_none_and_late_reply_is_discarded` — `slow` sleeps 0.2 s in `act`; `act(0, obs, 0.05)` → `(None, ≈0.05)`; next `act(1, obs, 1.0)` returns step 1's action, not step 0's.
  - `test_crash_in_act_marks_dead` — `crash_act` raises in `act`; `act` returns `(None, _)` and `alive` is False.
  - `test_relative_paths_resolve_to_bot_dir` — `relpath` reads `open("weights.txt")` in `__init__`; works with the test's cwd elsewhere.
- [ ] **Step 2:** Run → fail.
- [ ] **Step 3:** Implement. Spawn with `[sys.executable, "-m", "arenabots.bot_host", str(bot_dir)]`, `stdin=PIPE, stdout=PIPE, stderr=<log>`, `bufsize=1`, text mode utf-8; `env` = a copy with `PYTHONUNBUFFERED=1`. Timed waits via `queue.get(timeout=...)`.
- [ ] **Step 4:** Tests pass (also run them twice to catch flakiness).
- [ ] **Step 5:** Commit `feat(sdk): bot host over JSON-lines pipes with budgets`.

### Task 3: Referee (match and series)

**Files:**
- Create: `packages/arenabots/arenabots/{referee,botref}.py`, `packages/arenabots/tests/bots/bad_action/agent.py`, `packages/arenabots/tests/test_referee.py`

**Interfaces:**
- Consumes: `Environment`, `Match`, `MatchConfig`, `MatchResult` (Task 1); `BotProcess` (Task 2); `write_replay` (Task 1).
- Produces:
  - `run_match(env, bot_dirs: tuple[Path, Path], seed: int, *, replay_path: Path | None, log_dir: Path | None, names: tuple[str, str] = ("A", "B")) -> MatchOutcome`
  - `@dataclass MatchOutcome(result: MatchResult, seed: int, bot_time_s: tuple[float, float], timeouts: tuple[int, int], forfeits: tuple[bool, bool], sim_time_s: float, replay_path: Path | None)`
  - `run_series(env, bot_dirs, seeds: list[int], *, out_dir: Path | None, names) -> list[MatchOutcome]` — match k swaps sides when k is odd; each outcome's `result.winner` is expressed in **series** terms (0 = first bot passed in).
  - `botref.resolve(ref: str, env) -> Path` — `"house:<name>"` → `env.house_bots[name]`; otherwise an existing dir with `agent.py`; else `ValueError` with a helpful message.
  - Rules the loop enforces: `info = {"side": s, "env": env.name, "env_version": env.version, "config": asdict(config), "action_size": env.action_size}` (never the seed); reset beyond `reset_budget_s` → forfeit; per step, an action that is None or fails `env.sanitize_action` → `noop_action`, and a step over `step_hard_limit_s` counts in `timeouts`; cumulative `act` time over `match_budget_s` → forfeit; a dead process → forfeit. One forfeit → the other side wins with `reason="forfeit"`; both → `winner=None, reason="double_forfeit"`. Replay `meta` = env, env_version, replay_schema, seed, names, config, per-bot time and timeouts. A frame is recorded after every step.

- [ ] **Step 1: Write failing tests** (dummy env + fixture bots)
  - `test_better_bot_wins` — bot returning `[1]` vs `[0]` → winner 0, reason `"time"`; replay file exists with `config.steps` frames.
  - `test_series_swaps_sides_and_reports_series_winner` — 4 seeds, the `[1]` bot wins all 4 in series terms though it played side 1 in matches 2 and 4.
  - `test_bad_action_becomes_noop` — `bad_action` returns `None`, `"x"`, `[nan]`, `[1,2,3]` in rotation; the match completes, no exception.
  - `test_hang_forfeits` — `hang_init` vs `good` → winner 1 (good), reason `"forfeit"`, total wall time < reset budget + 2 s.
  - `test_double_forfeit_is_draw` — `hang_init` vs `hang_init` → `winner is None`, reason `"double_forfeit"`.
  - `test_budget_exceeded_forfeits` — `slow` (0.2 s/step) with a config `match_budget_s=0.5` → forfeit within ≈3 steps.
  - `test_seed_not_in_info` — `good` writes the `info` dict to its log; the log contains no `"seed"` key.
  - `test_resolve_house_and_path_and_error`.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Pass.
- [ ] **Step 5:** Commit `feat(sdk): referee with budgets, forfeits and series`.

### Task 4: Tanks arena, MuJoCo model, driving and turret physics

**Files:**
- Create: `packages/arenabots-tanks/pyproject.toml` (entry point `arenabots.envs: tanks = arenabots_tanks:ENV`), `arenabots_tanks/{__init__,params,arena,model}.py`, `tests/{test_arena.py,test_physics.py}`

**Interfaces:**
- Produces:
  - `params.py`: every number as a module constant, starting values: arena 8×8 m, wall height 0.6 m; chassis 0.5×0.4×0.15 m, 6 kg; wheel radius 0.08 m; max wheel torque/velocity tuned so top speed ≈1.5 m/s reached in ≈0.5 s; turret yaw inertia such that full turn rate (≈2.5 rad/s) is reached in ≈0.3 s; physics timestep 0.005 s (10 substeps per 20 Hz control step).
  - `@dataclass Layout(blocks: list[tuple[float, float, float, float]], spawns: tuple[tuple[float, float, float], tuple[float, float, float]])` — blocks as (cx, cy, half_w, half_h); spawns as (x, y, yaw).
  - `generate_layout(seed: int) -> Layout` — 3–5 block pairs, point-symmetric about the origin; no block within 1.0 m of a spawn or overlapping another; spawns in opposite corners facing the centre.
  - `build_mjcf(layout: Layout) -> str` — floor, four walls, blocks; per tank: free-joint chassis, two hinge drive wheels with `motor` actuators (left, right), two passive caster spheres, a turret body on a yaw hinge with a `motor` actuator and damping, a barrel geom; a pool of `params.PROJECTILES_PER_TANK` (6) free-joint projectile spheres per tank, parked below the floor with `contype/conaffinity` such that parked projectiles collide with nothing. Body/geom names: `tank{0,1}`, `turret{0,1}`, `proj{side}_{k}`, `block{k}`, `wall{k}`.

- [ ] **Step 1: Write failing tests**
  - `test_arena.py::test_layout_symmetric_and_clear` — for seeds 0..199: each block's mirror (−cx, −cy) exists; no overlap; ≥1.0 m from both spawns; inside the arena.
  - `test_arena.py::test_layout_deterministic` — same seed → equal Layout; different seeds differ for most of 0..49.
  - `test_physics.py::test_model_compiles` — `mujoco.MjModel.from_xml_string(build_mjcf(generate_layout(0)))`.
  - `test_physics.py::test_full_forward_drives_straight` — both tracks +1 for 1.5 s: displacement > 1.2 m, lateral drift < 0.15 m.
  - `test_physics.py::test_opposite_tracks_spin_in_place` — +1/−1 for 1 s: yaw change > 1.5 rad, displacement < 0.2 m.
  - `test_physics.py::test_turret_has_inertia` — turret command +1 from rest: rate after 0.05 s < 50% of the rate after 0.5 s.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement; install `pip install -e packages/arenabots-tanks`. **Step 4:** Pass; tune `params` until they do.
- [ ] **Step 5:** Commit `feat(tanks): arena generator and MuJoCo model`.

### Task 5: Tanks game rules (firing, heat, projectiles, damage, end)

**Files:**
- Create: `arenabots_tanks/game.py`, `tests/test_game.py`

**Interfaces:**
- Consumes: `Layout`, `generate_layout`, `build_mjcf`, `params` (Task 4); `MatchResult` (Task 1).
- Produces: `class TanksMatch` (implements `Match`): `__init__(seed: int, layout: Layout | None = None)` (None = `generate_layout(seed)`; tests pass hand-built layouts), test hook `place(side, x, y, yaw, turret=0.0)` (teleport at rest), `step(actions)`, `done`, `result()`, `frame()`, `header()`, plus test-facing `health: list[float]`, `heat: list[float]`, `time_s: float`, `model`, `data`, `stats: dict` (per side: shots, hits, damage_dealt). `observe` arrives in Task 6.
  - Action → actuators: `[left, right, turret, fire]`, first three clipped to [−1, 1] and scaled to max torque; fire when `fire > 0`.
  - Firing: allowed if `heat + HEAT_PER_SHOT ≤ HEAT_MAX` and `COOLDOWN_S` since last shot and a projectile is parked; spawn at the barrel tip with muzzle speed `MUZZLE_SPEED` (≈10 m/s) along the barrel plus the tank's velocity, slight upward pitch; recoil = equal and opposite impulse on the chassis. Heat cools at `HEAT_COOL_PER_S`. Start values: `HEAT_PER_SHOT=25`, `HEAT_MAX=100`, `COOLDOWN_S=0.4`, `HEAT_COOL_PER_S=20`.
  - Hits: after each substep, scan `data.contact`; projectile vs enemy tank geom → `DAMAGE` (start 10) once, then park the projectile; vs anything else (floor, wall, block, own tank after 0.1 s) → park. The shove is the physical collision itself.
  - End: any health ≤ 0 → done; both ≤ 0 in the same step → draw (`winner=None, reason="draw"`); one → `reason="ko"`; at 1200 steps → higher health wins `reason="time"`, equal → `winner=None, reason="time"`.
  - `frame()` = `{"t": time_s, "tanks": [{"x","y","yaw","tur","hp","heat"} ×2], "proj": [[side, x, y, z], ...active], "ev": [events this step: {"k":"shot"|"hit"|"miss", "s": side, ...}]}`. `header()` = `{"arena": [w, h], "blocks": [...], "spawns": [...], "params": {...render sizes}}`.

- [ ] **Step 1: Write failing tests**
  - `test_heat_limits_fire_rate` — hold fire for 3 s from cold: shot count between 5 and 9; heat never > 100.
  - `test_shot_hits_stationary_target` — place tanks 3 m apart facing each other with a clear line (helper that overrides layout to no blocks): side 0 fires once → within 1 s side 1 health = 90 and `stats[0]["hits"] == 1`.
  - `test_hit_shoves_target` — same setup: side 1 chassis displaced > 0.01 m away from the shooter.
  - `test_recoil_pushes_shooter_back`.
  - `test_cover_blocks_shot` — block between tanks: no damage.
  - `test_ko_ends_match` / `test_simultaneous_ko_is_draw` (set both healths to 10 and stage a mutual hit, or set health directly then apply damage in one step via a test hook) / `test_time_out_equal_health_is_draw`.
  - `test_projectile_pool_exhaustion_is_safe` — with all 6 projectiles in flight, fire requests are ignored without error.
  - `test_deterministic_same_seed_same_actions` — two runs, same seed + scripted actions → identical `frame()` lists.
  - `test_sim_cost` — 1200 steps of no-op actions with `time.process_time` ≤ 0.5 s (marked `@pytest.mark.perf`, run by default).
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Pass; adjust timestep/substeps or contact settings if `test_sim_cost` fails, keeping Task 4 tests green.
- [ ] **Step 5:** Commit `feat(tanks): firing, heat, projectiles, damage and match end`.

### Task 6: Tanks observations (cone, line of sight, lidar, noise, delay, events) and environment object

**Files:**
- Create: `arenabots_tanks/sensors.py`, `tests/test_sensors.py`; Modify: `arenabots_tanks/game.py` (`observe`), `arenabots_tanks/__init__.py` (`TanksEnvironment`, `ENV`)

**Interfaces:**
- Consumes: `TanksMatch` (Task 5), contract (Task 1).
- Produces:
  - `TanksMatch.observe(side) -> dict` with keys (all JSON numbers/lists):
    - `self`: `[vx, vy, yaw_rate, sin(yaw), cos(yaw), turret_rel_angle, turret_rate, heat/100, hp/100, time_left/60]` (velocities in the tank's own frame)
    - `enemy`: `[visible, rel_x, rel_y, rel_vx, rel_vy]` in the turret frame, zeros when not visible; visible iff the enemy centre is within `CONE_HALF_ANGLE` (start 30°) of the turret direction, within `SENSOR_RANGE` (12 m), and `mujoco.mj_ray` from the turret to the enemy hits the enemy first; Gaussian noise `POS_NOISE_STD` (0.05 m) on positions.
    - `lidar`: 16 ranges (metres, max 6) at fixed angles around the chassis, Gaussian noise `LIDAR_NOISE_STD` (0.02 m), cast against walls and blocks only.
    - `events`: `[was_hit, hit_dir_sin, hit_dir_cos, my_shot_hit]` since the last observation.
  - Sensor delay: `SENSOR_DELAY_STEPS = 2` — `observe` returns the observation computed two control steps earlier (the first steps repeat the initial one). Noise from `numpy.random.Generator(PCG64(seed * 2 + side))`, independent per side.
  - `TanksEnvironment`: `name="tanks"`, `version="0.1.0"`, `replay_schema="tanks/1"`, `config=MatchConfig(steps=1200, control_hz=20, step_budget_s=0.001, match_budget_s=1.2, reset_budget_s=2.0, step_hard_limit_s=0.05, series_len=4)`, `action_size=4`, `noop_action=[0,0,0,0]`, `sanitize_action` (list/tuple of 4 finite numbers → clipped floats, else None), `house_bots`, `templates`, `viewer_scene`, `guide` paths (files created in later tasks; paths may not exist yet).

- [ ] **Step 1: Write failing tests**
  - `test_enemy_visible_in_cone_with_clear_line`, `test_enemy_hidden_outside_cone`, `test_enemy_hidden_behind_block`.
  - `test_lidar_reads_wall_distance` — tank 1 m from a wall facing it: the forward ray reads 1.0 ± 0.1 (minus chassis offset as defined).
  - `test_observation_is_delayed_two_steps` — with noise params patched to 0: after teleporting the enemy into view, `visible` becomes 1 on the third observation, not the first.
  - `test_noise_independent_per_side_and_seeded`.
  - `test_observation_json_serialisable_and_shapes` — `json.dumps(obs)`; lengths 10/5/16/4.
  - `test_sanitize_action` — clips, rejects NaN/inf/wrong length/non-list.
  - `test_registry_finds_tanks` — `arenabots.registry.get_env("tanks").name == "tanks"` (entry point installed).
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Pass.
- [ ] **Step 5:** Commit `feat(tanks): observations and environment registration`.

### Task 7: House bots and balance

**Files:**
- Create: `arenabots_tanks/house/random_bot/agent.py`, `arenabots_tanks/house/heuristic/agent.py`, `tests/test_house.py`, `docs/balance.md` (repo root)

**Interfaces:**
- Consumes: `run_match`, `run_series` (Task 3); `ENV` (Task 6).
- Produces: `ENV.house_bots == {"random": <dir>, "heuristic": <dir>}`. Heuristic behaviour: keep a last-seen estimate of the enemy (position + velocity, dead-reckoned while hidden); rotate the turret toward the predicted intercept point (lead by distance / muzzle speed); fire when aim error < 5° and heat ≤ 75; drive to keep 2.5–4 m range, strafing perpendicular when in range, using lidar to steer off walls; when nothing seen for 1.5 s, sweep the turret. Numpy + stdlib only.

- [ ] **Step 1: Write failing tests**
  - `test_heuristic_beats_random` — `run_series(ENV, (heuristic, random), seeds=range(20))`: heuristic wins ≥ 16, no forfeits.
  - `test_house_bots_fit_budget` — in those matches, each house bot's `bot_time_s` ≤ 0.6 s (half the budget) and `timeouts == 0`.
  - `test_heuristic_mirror_is_decisive` — heuristic vs heuristic, 20 seeds: ≥ 60% of matches end by `"ko"` or a health difference ≥ 20 (matches are decisive within 60 s, spec §12).
- [ ] **Step 2:** Run → fail. **Step 3:** Implement the bots. **Step 4:** Tune `params` (damage, heat, muzzle speed, noise, cone) until all pass; record the final numbers and the 20-seed results table in `docs/balance.md`.
- [ ] **Step 5:** Commit `feat(tanks): house bots and first balance pass`.

### Task 8: CLI (`new`, `run`, `eval`, `check`) and static checks

**Files:**
- Create: `packages/arenabots/arenabots/{cli,checks}.py`, `arenabots_tanks/templates/heuristic/agent.py` (copy of the house heuristic with comments for a newcomer), `packages/arenabots/tests/test_cli.py`, `packages/arenabots/tests/test_checks.py`; Modify: `packages/arenabots/pyproject.toml` (`[project.scripts] arenabots = "arenabots.cli:main"`)

**Interfaces:**
- Consumes: registry, referee, botref, replay.
- Produces (argparse; every command exits 0 on success, 1 on failure, 2 on usage error; `--json` prints one JSON object to stdout and nothing else):
  - `arenabots envs` — list installed environments.
  - `arenabots new <dir> --env E [--template NAME]` — copies `env.templates[NAME]` (default first) into `<dir>`; refuses a non-empty dir.
  - `arenabots run <botA> <botB> --env E [--seeds N | --seed S] [--out DIR]` — runs a series; prints per-match winner/reason/health, series score, replay paths (default out dir `runs/<timestamp>/`).
  - `arenabots eval <bot> --env E [--seeds N=10]` — series vs every house bot; prints win/draw/loss per house bot.
  - `arenabots check <bot> --env E` — static checks then one match vs `house:random`; prints pass/fail with reasons; fails on forfeit, any timeout, or bot time > 80% of `match_budget_s`.
  - `checks.static_check(bot_dir: Path) -> list[str]` (problems; empty = ok): `agent.py` exists; defines class `Agent` with `reset` and `act` (by `ast`); total size ≤ 20 MB; every `import`/`from` in `*.py` is stdlib (`sys.stdlib_module_names`), `numpy`, `onnxruntime`, or a module inside the bot dir.

- [ ] **Step 1: Write failing tests**
  - `test_checks.py`: missing agent.py; no Agent class; `import torch` flagged; local `from mylib import x` (mylib.py in dir) allowed; 21 MB file flagged.
  - `test_cli.py` (subprocess with the venv python, dummy env not available via entry points → use `tanks` with `--seeds 1`): `envs --json` lists tanks; `new` then `check --json` on the new bot → `{"ok": true, ...}`; `run house:heuristic house:random --env tanks --seeds 2 --json` → 2 matches, replay files exist; `new` into a non-empty dir → exit 1; `check` on a bot importing torch → exit 1 with the reason in JSON.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Pass.
- [ ] **Step 5:** Commit `feat(sdk): arenabots CLI new/run/eval/check`.

### Task 9: Replay viewer (shared player + tanks scene) and `arenabots view`

**Files:**
- Create: `packages/arenabots/arenabots/viewer/{index.html,player.js,timeline.js,style.css,vendor/three.module.min.js}`, `arenabots_tanks/viewer/scene.js`, `viewer-tests/timeline.test.mjs`, `viewer-tests/scene-state.test.mjs`; Modify: `cli.py` (`view`)

**Interfaces:**
- Consumes: replay format (Task 1); tanks `frame()`/`header()` schema (Task 5).
- Produces:
  - `timeline.js` (pure, no DOM): `export function sampleAt(frames, tSeconds) -> { i, alpha }` and `export function lerpFrame(a, b, alpha, angleKeys) -> frame` (angles interpolate the short way round); `export function clockFromPlayback({ playing, speed, lastT, nowMs, prevNowMs, duration }) -> t`.
  - Scene module contract (what any env's `scene.js` exports): `export function createScene(THREE, root, header, meta) -> { update(frame, events), setFollow(side | null), setCones(bool), dispose() }`. The player owns the renderer, camera controls, the clock, scrub bar, play/pause, speed (0.5/1/2/4×), follow buttons, cone toggle, names and result banner; the scene owns meshes.
  - Tanks `scene.js`: stylized low-poly — floor grid, walls, blocks, two tanks in distinct colours with turret and barrel, projectiles with short tracers, hit sparks and a brief flash on the hit tank, health and heat bars (HTML overlay), sensor cone meshes (toggle). `export function coneGeometryParams(header) -> { halfAngle, range }` (pure, tested).
  - `arenabots view <replay.json.gz> [--port P] [--no-open]` — serves the viewer dir plus `/replay` (the decompressed JSON) and `/scene.js` (the env's `viewer_scene`, chosen by the replay's `meta.env`) on `127.0.0.1` from a stdlib `http.server` on a free port, opens the browser, serves until Ctrl-C. `index.html` loads `three.module.min.js` (vendored r170, MIT, licence header kept) via an import map, then `player.js`.
- [ ] **Step 1: Write failing tests** (`node --test viewer-tests`)
  - `sampleAt` at 0, mid-frame, past the end (clamps to last), on a 1-frame replay.
  - `lerpFrame` interpolates positions; yaw from 3.1 to −3.1 goes through π, not 0.
  - `clockFromPlayback` advances by `speed × dt` while playing, holds while paused, clamps at duration.
  - `coneGeometryParams` matches header params.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement. **Step 4:** Node tests pass. Python test `test_cli.py::test_view_serves_replay` — start `view --no-open --port 0 --json` in a subprocess, read the announced URL, GET `/`, `/replay`, `/scene.js` → 200; terminate it.
- [ ] **Step 5: Verify in Chrome:** `arenabots run house:heuristic house:random --env tanks --seed 3`, then `arenabots view <replay>`; drive the page with the Chrome tools at 390×844 and 1280×800: tanks move smoothly, shots, sparks and health bars match the result banner, scrub/speed/follow/cone toggle work, no console errors. Save screenshots to `out/viewer/`. Stop the server.
- [ ] **Step 6:** Commit `feat(viewer): replay player and tanks scene; arenabots view`.

### Task 10: Gym environment and PPO example

**Files:**
- Create: `arenabots_tanks/gym_env.py`, `arenabots_tanks/train_ppo.py`, `arenabots_tanks/templates/ppo/{agent.py,README.md}`, `tests/test_gym_env.py`, `tests/test_train_smoke.py`; Modify: `arenabots-tanks/pyproject.toml` (`[project.optional-dependencies] train = ["stable-baselines3>=2.3", "torch"]`)

**Interfaces:**
- Consumes: `TanksMatch`, `ENV` (Tasks 5–6); house bots (Task 7).
- Produces:
  - `TanksGymEnv(gymnasium.Env)`: `__init__(opponent: str | Callable[[dict], list] = "house:random", seed: int | None = None, side: int | None = None)`; observation space `Box(-inf, inf, (35,), float32)` = `flatten_obs(obs)`; action space `Box(-1, 1, (4,), float32)`; reward per step = `(damage dealt − damage taken) / 100`, plus `+1` / `−1` / `0` at the end for win / loss / draw; `terminated` at KO, `truncated` at time. The opponent runs in-process (imports the bot's `agent.py` via `importlib`, not a subprocess) for training speed; `side` random per episode when None.
  - `flatten_obs(obs: dict) -> np.ndarray` (order: self, enemy, lidar, events), exported for bots.
  - `train_ppo.py`: `python -m arenabots_tanks.train_ppo --steps N --out DIR [--opponents random,heuristic] [--envs 8]`; SB3 PPO, MLP 2×64 tanh, `SubprocVecEnv`; opponents sampled per episode; saves `DIR/policy.npz` via `export_npz(model, path)` (weights + biases of the policy mean network as numpy arrays) and logs win rate vs each opponent every eval interval.
  - `templates/ppo/agent.py`: loads `policy.npz` from its own dir, numpy forward pass (tanh MLP), `flatten_obs` copied inline (bots may not import arenabots_tanks), fire if output[3] > 0. `README.md`: how to train and copy `policy.npz` in.
- [ ] **Step 1: Write failing tests**
  - `test_gym_env.py::test_passes_gymnasium_checker` — `gymnasium.utils.env_checker.check_env(TanksGymEnv(seed=0))`.
  - `test_gym_env.py::test_episode_ends_and_rewards_sum_sensibly` — random actions: episode ends ≤ 1200 steps; terminal reward ∈ {−1, 0, 1} added.
  - `test_gym_env.py::test_flatten_matches_template_copy` — template agent's inline flatten equals `flatten_obs` on 20 random observations.
  - `test_train_smoke.py` (skipped if SB3 missing): `--steps 2048 --envs 2` produces `policy.npz`; copying it into a `new --template ppo` bot passes `arenabots check`.
- [ ] **Step 2:** Run → fail. **Step 3:** Implement; `pip install -e "packages/arenabots-tanks[train]"` (CPU torch). **Step 4:** Pass.
- [ ] **Step 5: Verify the spec's success bar:** a full CPU run (`--steps` sized to finish in ≤ 60 min on this laptop; record the number) → the trained bot beats `house:random` in ≥ 80% of `arenabots eval --seeds 20` and passes `check`. Record time, steps and results in `docs/balance.md`. If it fails, tune reward shaping / steps / network size, not the success bar.
- [ ] **Step 6:** Commit `feat(tanks): gym env and PPO example`.

### Task 11: Agent guides and an end-to-end agent dry run

**Files:**
- Create: `arenabots_tanks/GUIDE.md`, `packages/arenabots/QUICKSTART.md`, `README.md` (fill in); Modify: `AGENTS.md`, `packages/arenabots/arenabots/cli.py` (`arenabots guide --env E` prints the env guide; `arenabots guide` prints the quickstart)

**Interfaces:**
- Consumes: everything above.
- Produces: `QUICKSTART.md` — install, `envs`, `new`, `run`, `eval`, `check`, `view`, the bot interface, the allowed imports, the time budget, and (marked "coming in phase 2") `login`/`submit`/`status`. `GUIDE.md` — Tanks rules, observation layout with indices (as Task 6), action layout, scoring, budget numbers, house bots, strategy tips, the PPO path, what `check` verifies. Every number in the guides comes from `params.py`/`ENV.config` (a test asserts the key numbers in `GUIDE.md` match: 60 s, 20 Hz, 1 ms, 30° cone, 16 lidar rays, 100 health).
- [ ] **Step 1:** Write `test_guides.py::test_guide_numbers_match_params` → fail. **Step 2:** Write the guides and `guide` command. **Step 3:** Pass.
- [ ] **Step 4: Agent dry run:** dispatch a fresh subagent with only: "In an empty folder `C:\dev\arenabots-trial`, with the venv at `C:\dev\arenabots\.venv`, run `arenabots guide`, then build a Tanks bot that beats `house:heuristic` as often as you can in 30 minutes and passes `check`." Record where it got stuck; fix the guide or CLI for each real snag; delete the trial folder.
- [ ] **Step 5:** Full verification: `pytest packages -q`, `node --test viewer-tests`, all green. Commit `docs: agent quickstart and Tanks guide`.
