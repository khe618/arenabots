"""The contract every environment implements."""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Protocol, runtime_checkable

REASONS = ("ko", "time", "forfeit", "double_forfeit", "draw")


@dataclass(frozen=True)
class MatchConfig:
    steps: int
    control_hz: int
    step_budget_s: float
    match_budget_s: float
    reset_budget_s: float
    step_hard_limit_s: float
    series_len: int


@dataclass
class MatchResult:
    winner: int | None
    reason: str  # one of REASONS
    stats: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return asdict(self)


@runtime_checkable
class Match(Protocol):
    done: bool

    def observe(self, side: int) -> dict: ...

    def step(self, actions: list[list[float]]) -> None: ...

    def result(self) -> MatchResult: ...

    def frame(self) -> dict: ...

    def header(self) -> dict: ...


@runtime_checkable
class Environment(Protocol):
    name: str
    version: str
    replay_schema: str
    config: MatchConfig
    action_size: int
    noop_action: list[float]
    house_bots: dict[str, Path]
    templates: dict[str, Path]
    viewer_scene: Path | None
    guide: Path | None

    def new_match(self, seed: int) -> Match: ...

    def sanitize_action(self, raw) -> list[float] | None: ...
