"""Environment discovery via entry points, plus explicit registration for tests."""
from __future__ import annotations

from importlib.metadata import entry_points

from .contract import Environment

GROUP = "arenabots.envs"
_registered: dict[str, Environment] = {}
_loaded: dict[str, Environment] | None = None


def register(env: Environment) -> None:
    _registered[env.name] = env


def _discover() -> dict[str, Environment]:
    global _loaded
    if _loaded is None:
        _loaded = {ep.name: ep.load() for ep in entry_points(group=GROUP)}
    return _loaded


def available() -> list[str]:
    return sorted({**_discover(), **_registered})


def get_env(name: str) -> Environment:
    if name in _registered:
        return _registered[name]
    found = _discover()
    if name in found:
        return found[name]
    raise KeyError(f"unknown environment {name!r}; available: {available()}")
