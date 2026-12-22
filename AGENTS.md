# AGENTS.md

Arenabots: players submit Python controllers that fight in physics environments.

## Packages

- `packages/arenabots` - the environment-neutral SDK: environment contract, registry
  (entry-point group `arenabots.envs`), replay files.
- `packages/arenabots-tanks` - Tanks, environment 1: MuJoCo sim, sensors, house bots,
  templates, Gym env + PPO trainer (`[train]` extra), viewer scene, `GUIDE.md`.

## Commands

- Venv at repo root: `py -3.12 -m venv .venv`, then `.venv/Scripts/python -m pip install -e packages/arenabots pytest`
- Tests: `.venv/Scripts/python -m pytest packages -q` (both packages; the training smoke test needs the `[train]` extra)
- CLI: `.venv/Scripts/python -m arenabots.cli --help` (guide/envs/new/run/eval/check/view).
- Agent docs: `arenabots guide` (SDK `arenabots/QUICKSTART.md`), `arenabots guide --env tanks` (`arenabots_tanks/GUIDE.md`); `test_guides.py` checks the guide's numbers against `params.py`.
- PPO training: `python -m arenabots_tanks.train_ppo --steps N --out out/ppo --envs 4`; each worker holds ~1 GB of commit memory, so size `--envs` to free RAM and make sure no earlier run is still alive.
- Watch a replay: `arenabots view <replay.json.gz>` (serves on 127.0.0.1, Ctrl-C to stop).
- Viewer JS tests (Node 22): `node --test "viewer-tests/*.test.mjs"` (a bare directory argument does not work).
- Site (`site/`, Next.js + Drizzle; Node 22): `cd site && npm ci`; tests `npx vitest run`; dev server `npm run dev` (PGlite in `site/.pglite/` when `DATABASE_URL` is unset); migrations `npx drizzle-kit generate` (output in `site/drizzle/`); after environment changes re-run `python -m arenabots.export_envs site`.

## Constraints

- No environment names (e.g. the Tanks env) anywhere in `packages/arenabots/`; `test_no_env_leak.py` enforces it.
- SDK runtime deps: numpy only.
- Low-memory machine: run one server at a time.
- Both bots of a match think concurrently; fair time charging assumes >= 3 cores per match (2 bots + referee). Size the phase-2 sandbox accordingly.
- Shell is Git Bash under Claude Code; PowerShell otherwise.
