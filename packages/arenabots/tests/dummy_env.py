"""A tiny two-player counter environment used by SDK tests."""
from __future__ import annotations

import math
from pathlib import Path

from arenabots.contract import MatchConfig, MatchResult


class DummyMatch:
    def __init__(self, steps: int):
        self._steps = steps
        self.t = 0
        self.scores = [0.0, 0.0]
        self.done = False

    def observe(self, side: int) -> dict:
        return {"side": side, "t": self.t, "scores": list(self.scores)}

    def step(self, actions):
        for i in range(2):
            self.scores[i] += actions[i][0]
        self.t += 1
        if self.t >= self._steps:
            self.done = True

    def result(self) -> MatchResult:
        a, b = self.scores
        winner = None if a == b else (0 if a > b else 1)
        return MatchResult(winner, "time", {"scores": list(self.scores)})

    def frame(self) -> dict:
        return {"t": self.t, "scores": list(self.scores)}

    def header(self) -> dict:
        return {"players": 2}


class DummyEnv:
    name = "dummy"
    version = "0"
    replay_schema = "dummy/1"
    config = MatchConfig(steps=20, control_hz=20, step_budget_s=1.0, match_budget_s=60.0,
                         reset_budget_s=5.0, step_hard_limit_s=5.0, series_len=3)
    action_size = 1
    noop_action = [0.0]
    house_bots: dict[str, Path] = {}
    templates: dict[str, Path] = {}
    viewer_scene: Path | None = None
    guide: Path | None = None

    def new_match(self, seed: int) -> DummyMatch:
        return DummyMatch(self.config.steps)

    def sanitize_action(self, raw):
        try:
            a = [float(x) for x in raw]
        except (TypeError, ValueError):
            return None
        if len(a) != 1 or not all(math.isfinite(x) for x in a):
            return None
        return a
