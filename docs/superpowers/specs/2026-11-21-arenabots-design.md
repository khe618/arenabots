# Arenabots — design

Status: draft for owner approval · 2026-11-21

## 1. Intent

An always-on, public platform for head-to-head bot competitions in simulated
physics environments. Players submit a controller; it plays everyone else's
controller, earns a rating on a ladder, and every match can be watched as a 3D
replay in the browser.

The platform is generic: each competition is an **environment** (a game with
its own sim, rules and viewer) plugged into shared accounts, submissions,
sandboxed match running, ratings and replays. v1 ships one environment,
**Tanks** (section 4), and the platform is built so a second one is a new
package plus a viewer module, not a rewrite.

Why it should exist: Kaggle-style simulation competitions and the academic
robotics challenges (League of Robot Runners, BARN, ATEC, RoboChess, LeHome)
are one-season, researcher-oriented and hard to watch. AWS DeepRacer — the one
consumer-grade robotics ladder — ended after 2024. Robocode proved coders love
writing tank AIs, but it is 2D with no real physics. This is the fun,
persistent, watchable version, with believable physics underneath.

Two things make it different from CodinGame/Robocode:

1. **Agent-first.** The main way in is a coding agent (Claude Code, Codex):
   it reads one doc, installs a package, trains or writes a policy, tests it
   locally, and submits from the command line. There is no in-browser IDE.
2. **RL-shaped problems.** Environments have the ingredients reinforcement
   learning is good at — hidden information, noisy sensors, control against
   momentum, a reward that is the outcome. Any policy may win: a hand-written
   heuristic beating a trained network is fine.

Later (not v1): more environments, possibly sponsored by companies with real
problems.

## 2. Goals, non-goals, anti-goals

**Goals**
- Fun first: matches look good and feel competitive (rating, rivals,
  highlight replays).
- Physical and believable: real rigid-body physics (MuJoCo), plausible motors
  and sensors. Not matched to real hardware.
- Open to anyone: GitHub sign-in, submit from the CLI, ranked automatically.
- A coding agent can go from zero to a ranked bot by following one doc.
- Generic platform, one environment in v1.
- Runs free: Vercel Hobby + free-tier database/storage.

**Non-goals (v1)**
- A second environment, or tooling for third parties to author environments.
- In-browser IDE, live (non-replay) spectating, keyboard play in the browser.
- Cash prizes, sponsors, revenue (Hobby is non-commercial).
- Free GPU training for players; large neural networks at match time.
- Teams / more than two players per match.
- Sim-to-real fidelity or any specific real robot.

**Anti-goals** (failure even if it technically works)
- A ladder that feels dead: submitting and then waiting hours for a rating.
- Results that can't be trusted: a replay that disagrees with the score, or a
  bot that can read its opponent's code or the hidden seeds.
- An entry barrier that needs a GPU or a day of setup before a first match.
- A surprise bill. Over-budget means "slower ladder", never "charges".
- Strangers' code reaching anything but its own match.
- Tanks-specific assumptions leaking into platform code (database, runner,
  CLI, site) so that a second environment needs platform surgery.

## 3. The environment contract

What every environment provides, and all the platform may assume:

- **A Python package** (on top of a shared platform SDK) with: the sim; a
  Gymnasium-style single-agent API (opponent supplied as a policy) and a
  two-policy match API; example bots; a training example.
- **A referee entry point:** given (env version, seed, two bots, match
  config), run one match, return the result (win/loss/draw per side plus
  env-specific stats as a JSON blob) and the replay file. Deterministic from
  (env version, seed, recorded actions).
- **Match config:** match length, control rate, per-step and per-match time
  budget, series length. The platform enforces the budgets; the env sets them.
- **A replay schema** (versioned) and a **viewer module** for the site that
  renders it. The platform's player chrome (scrub, pause, speed, names,
  series score) is shared; the scene is the env's.
- **Docs:** an agent guide for the env (observation, action, rules, tips).
- **A cost estimate** per match, used by the budget governor.

Players, bots, matches and ratings are always **per environment**: a user has
one active bot per environment, and each environment has its own ladder.

The CLI and submission format are generic: `arenabots new --env tanks`,
`arenabots submit --env tanks`, etc.

## 4. Environment 1: Tanks

### 4.1 Robot
- Wheeled base driven like a tank (left and right track), with mass, motor
  torque and speed limits, and friction — it slips when floored or rammed.
- A turret on top with real inertia: it takes time to start and stop turning.
- A cannon firing physical projectiles (gravity, travel time, recoil that
  nudges the shooter). A hit does damage and shoves the target.
- Heat: each shot adds heat; above the cap the gun can't fire until it cools.
- Health: 100. Zero health ends the match.

### 4.2 Arena
- A walled square, roughly room-sized relative to the robots.
- A few low cover blocks that stop sight and shots. Layout is generated from
  the match seed (symmetric, so neither side is favoured) so no one can
  memorise a single map. The generator is public; ladder seeds are secret.

### 4.3 What a bot sees (each control step)
- Its own state: velocity, heading, turret angle and speed, heat, health,
  time remaining.
- A forward sensor cone on the turret: when the enemy is inside it and not
  behind cover, a noisy relative position (and velocity estimate). Otherwise
  nothing — bots must track and predict.
- A ring of range readings to walls/cover (lidar-like, noisy).
- Events since the last step: "I was hit (direction)", "my shot hit".
- Sensor readings arrive with a small fixed delay (a few steps).

### 4.4 What a bot does
At **20 Hz**: left track, right track, turret turn (each in [-1, 1]) and fire
(bool). Physics runs at a finer internal step.

### 4.5 Winning
- Reduce the opponent to zero health, or have more health when the
  **60-second** clock runs out; equal health is a draw.
- A series is several matches on different seeds with sides swapped (default
  2–4, builder's call within the budget). Ratings update per match.

### 4.6 Time budget (owner decision: stay free, small bots)
- About **1 ms of CPU per step** on average per bot, with a per-match total
  (≈1.2 s per bot per match) and some burst allowance for the first step
  (loading weights). Enough for heuristics and the small MLP policies typical
  of RL; large networks are out of scope.
- A step over budget gets a no-op action; a bot that crashes or exceeds the
  match total forfeits that match.
- `check` measures a bot against the same budget locally, so the docs can
  say plainly "if `check` passes, it fits".

### 4.7 Viewer
Stylized, readable 3D (three.js), not photoreal: tracers, hit sparks and
shove, health and heat bars, each bot's colour; a follow-camera per bot; a
toggle showing each bot's sensor cone.

## 5. How players enter (agent-first)

### 5.1 The packages
- A public platform SDK/CLI package plus one package per environment, all
  pip-installable, open source (MIT) on GitHub so players can read and train
  against the sim. The website code stays private.
- CLI, all non-interactive with `--json` output for agents:
  `login` (paste a token from the website), `new` (scaffold a bot for an env),
  `run` (local match/series), `eval` (vs the env's bundled baselines),
  `check` (validate a bot exactly as the server will, including the time
  budget), `submit`, `status` (rating, recent matches, replay links), and a
  way to open a local replay in the viewer.
- Tanks examples: random, a scripted heuristic (track, lead the target, use
  cover), and a PPO training script that runs on a laptop CPU in under an hour
  and produces a policy that beats random and fits the time budget.
- One `AGENTS.md`-style guide per env plus a platform quickstart, also served
  at stable URLs on the site (plus `llms.txt`).

### 5.2 What gets submitted
- A directory with `agent.py` exposing a class with `reset(info)` and
  `act(obs) -> action`, plus optional weight files. Size cap ~20 MB.
- CPU only, against a fixed, documented set of preinstalled libraries
  (numpy, onnxruntime; more only if the sandbox image and time budget allow —
  builder's call). No installs at match time.
- Code and weights are private; profiles show results, not code.

### 5.3 Accounts and limits
- GitHub OAuth sign-in. A token page issues an API token for the CLI.
- Public profile: bots per env, versions, rating history, recent replays.
- Limits: a few submissions per user per day; one active bot per user per
  environment (a new version takes over its ladder slot; old versions stay
  viewable).

## 6. The ladder (per environment)

- Rating: a skill system that handles draws and uncertainty (Glicko-2 or
  TrueSkill — builder's call).
- **Placement:** a new submission plays ~10 matches against bots near its
  estimated rating, ahead of all background work, so a player gets a
  provisional rating within ~10 minutes.
- **Background:** spare budget runs series between nearby-rated bots,
  weighted toward the top of the table and toward uncertain ratings.
- **Budget governor:** the site meters sandbox CPU used this month (across all
  environments) and paces background matches to stay under the Hobby
  allowance with a safety margin (target ~150–250 matches/day). Placement has
  priority; when the month's budget is nearly gone, new submissions queue and
  the site says so. It never fails silently.
- Built-in house bots (the baselines) sit on each ladder so a new player
  always has someone to play.
- **Env versions:** one live version per environment. A physics or balance
  change bumps the version; every bot moves to it, ratings carry over with
  widened uncertainty. Replays store their env and replay-schema version, and
  the viewer keeps old schema versions playable.
- Single season in v1; seasons that reset a ladder come later.

## 7. Watching

- **Replay file:** per-tick render state (env-defined schema), compressed;
  target ~100–300 KB per match. Retention: every placement replay and the most
  recent N per bot; older background replays pruned.
- **Viewer:** shared player chrome plus the env's scene module; works on a
  phone.
- **Pages:**
  - Landing: an autoplaying featured replay (a recent top-ladder match), a
    one-line pitch, the agent quickstart, and the list of environments (one in
    v1).
  - Environment page: rules summary, its ladder, its docs.
  - Ladder: rank, bot, owner, rating, record, trend.
  - Bot / profile: versions, rating history, recent matches.
  - Match: the replay, both bots, the series score.
  - Docs: platform quickstart and per-env guides (human-readable and raw).

## 8. Architecture

Approach chosen by the owner: **MuJoCo in Python everywhere** — each
environment's sim is one Python package, used both by players locally and by
the referee.

Approaches considered:
1. **MuJoCo in Python everywhere (chosen).** Real robotics engine, standard RL
   tooling, a coding agent already knows it; exact parity between local and
   ladder. Cost: no live browser play in v1; a bit more CPU per match than a
   custom engine.
2. Custom 2.5D NumPy/JAX physics: ~10× cheaper per match and faster to train,
   but we write and debug a physics engine, it's less "real robotics", and it
   is harder to reuse across future environments.
3. MuJoCo in both Python and the browser (WASM): live play in the browser, but
   keeping two sims bit-identical is hard and expensive for an agent-first v1.

Components:
- **Website + API:** Next.js on Vercel Hobby. Sign-in, token issue, submit
  upload, environment/ladder/profile/match pages, docs, result callbacks.
- **Database:** free-tier Postgres (Supabase or Neon — builder's call). Users,
  environments, bots, versions, matches, ratings, the job queue, the monthly
  budget meter. Environment-specific data lives in JSON columns, not
  env-specific tables.
- **File storage:** submissions and replays in free-tier object storage
  (Vercel Blob or Supabase Storage).
- **Match runner:** Vercel Sandbox (isolated microVM), one sandbox per series.
  A generic referee harness loads the environment's referee entry point and
  runs each bot in its own process under its own unprivileged user, with no
  network, unable to read the other bot's files, the seeds, or the referee.
  It talks to bots over pipes, enforces the env's time budgets, writes the
  replay and posts the result back with a single-use job token.
- **Scheduling:** submissions trigger placement directly. Background work needs
  a trigger more often than Hobby's once-a-day cron — e.g. each finished
  series starts the next while budget remains, plus a free external heartbeat.
  Builder's call within the constraints below.

Constraints (Vercel Hobby, per current docs — verify at build time): Sandbox
gives 5 active CPU-hours/month, 5,000 sandbox creations/month, 10 concurrent,
45 min max each, iad1 only; over the limit, creation pauses until next cycle
(no charge). Hobby is for non-commercial use.

Scale-up path (not v1): move the runner to a ~$6/month worker server; the site
stays on Vercel. Only the runner changes.

## 9. Trust and abuse

- Untrusted code runs only inside sandboxes; never in a Vercel function and
  never on the owner's droplet.
- Ladder seeds are secret and generated per series; sims and generators are
  public so players can train.
- Submission rate limits; size caps; one ladder slot per GitHub account per
  environment.
- No cash prizes, so no identity checks beyond GitHub; duplicate accounts are
  tolerated in v1.
- A result is accepted only from the sandbox holding that job's token, and
  only once.

## 10. Success for v1

- A fresh coding agent, given only the docs URL, gets a Tanks bot ranked on
  the ladder without help.
- A new submission has a provisional rating within ~10 minutes.
- The bundled PPO example trains on a laptop CPU in under an hour, beats the
  random bot, and passes `check`.
- Replays play smoothly on a phone.
- No Tanks-specific code in the platform's database schema, runner harness,
  CLI or site shell.
- Running cost: $0/month.

## 11. Name and owner setup
- **Name (owner decision): Arenabots.** Pip packages, CLI and site use
  `arenabots` (e.g. `pip install arenabots`, `arenabots.vercel.app`); both
  were free on 2026-11-21.
- **Owner setup steps** (at build time): PyPI account for publishing, GitHub
  OAuth app, Vercel project, free database and storage accounts.

## 12. Left to the builder
- Exact Tanks physics parameters, robot and arena dimensions, damage, heat and
  cooling, sensor noise and delay, cone width — tuned so matches are decisive
  within 60 s and both aiming and positioning matter.
- Observation/action encodings, replay formats, compression.
- Rating system, matchmaking weights, series length, retention N.
- Database and storage provider among free tiers; background scheduling.
- Library set inside the sandbox (after measuring image size, start time and
  per-step overhead).
- Visual style of the viewer and site, within "fun, readable, phone-friendly".
- CLI command names; repo layout (one repo or several).
