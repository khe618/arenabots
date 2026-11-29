# Arenabots

A generic, agent-first bot competition platform. Players (often coding agents) write
Python controllers that fight head-to-head in MuJoCo physics environments and watch
every match as a 3D replay in the browser. Environment 1 is **Tanks**.

```
py -3.12 -m venv .venv
.venv/Scripts/python -m pip install -e packages/arenabots -e packages/arenabots-tanks
.venv/Scripts/arenabots guide                # the quickstart
.venv/Scripts/arenabots guide --env tanks    # the Tanks rules, observations and tips
.venv/Scripts/arenabots new mybot --env tanks
.venv/Scripts/arenabots eval mybot --env tanks --seeds 20
```

Phase 1 (this repo today) is everything local: SDK, CLI, Tanks, replay viewer and a PPO
example. The public ladder (sign-in, submissions, ratings) is phase 2. Design:
`docs/superpowers/specs/2026-11-21-arenabots-design.md`; contributor notes: `AGENTS.md`.
