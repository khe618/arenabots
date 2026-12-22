"""Arenabots environment 1: Tanks (1v1 wheeled tanks with turrets in MuJoCo)."""
from __future__ import annotations

import math
import numbers
from pathlib import Path

import numpy as np
from arenabots.contract import MatchConfig

from . import params as P
from .game import TanksMatch

_HERE = Path(__file__).resolve().parent


class TanksEnvironment:
    """The `arenabots.envs` entry point `tanks`.

    house_bots / templates list every bot and template this package ships, as a
    fixed mapping (dict order = CLI default first). Their directories are added
    by later tasks; a missing one surfaces as a clear "no agent.py" error at use
    time rather than silently changing what the CLI lists.
    """

    name = "tanks"
    version = "0.2.0"  # 0.2: heat became ammo (starts full, drains per shot)
    replay_schema = "tanks/3"  # 3: tanks carry ammo (was heat); 2: proj entries gained a slot id
    config = MatchConfig(steps=P.MATCH_STEPS, control_hz=P.CONTROL_HZ, step_budget_s=0.001,
                         match_budget_s=1.2, reset_budget_s=2.0, step_hard_limit_s=0.05,
                         series_len=4)
    action_size = 4
    noop_action = [0.0, 0.0, 0.0, 0.0]
    house_bots = {"random": _HERE / "house" / "random_bot", "heuristic": _HERE / "house" / "heuristic"}
    templates = {"heuristic": _HERE / "templates" / "heuristic", "ppo": _HERE / "templates" / "ppo"}
    viewer_scene = _HERE / "viewer" / "scene.js"
    guide = _HERE / "GUIDE.md"

    def new_match(self, seed: int) -> TanksMatch:
        return TanksMatch(seed)

    def sanitize_action(self, raw) -> list[float] | None:
        """[left, right, turret, fire]: a list/tuple of 4 finite numbers -> floats clipped to
        [-1, 1]; anything else -> None (the referee substitutes the no-op)."""
        if not isinstance(raw, (list, tuple)) or len(raw) != self.action_size:
            return None
        out = []
        for v in raw:
            if isinstance(v, (bool, np.bool_)) or not isinstance(v, numbers.Real):
                return None
            try:
                f = float(v)
            except OverflowError:  # e.g. a JSON integer like 10**400
                return None
            if not math.isfinite(f):
                return None
            out.append(min(1.0, max(-1.0, f)))
        return out


ENV = TanksEnvironment()
