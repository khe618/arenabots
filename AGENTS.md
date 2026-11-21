# AGENTS.md

Arenabots: players submit Python controllers that fight in physics environments.

## Packages

- `packages/arenabots` - the environment-neutral SDK: environment contract, registry
  (entry-point group `arenabots.envs`), replay files.
- `packages/arenabots-tanks` - Tanks, environment 1 (added in later tasks).

## Commands

- Venv at repo root: `py -3.12 -m venv .venv`, then `.venv/Scripts/python -m pip install -e packages/arenabots pytest`
- Tests: `.venv/Scripts/python -m pytest packages/arenabots -q`
- CLI: added in a later task.

## Constraints

- No environment names (e.g. the Tanks env) anywhere in `packages/arenabots/`; `test_no_env_leak.py` enforces it.
- SDK runtime deps: numpy only.
- Low-memory machine: run one server at a time.
- Both bots of a match think concurrently; fair time charging assumes >= 3 cores per match (2 bots + referee). Size the phase-2 sandbox accordingly.
- Shell is Git Bash under Claude Code; PowerShell otherwise.
