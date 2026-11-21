"""Resolve a bot reference (``house:<name>`` or a directory path) to a bot directory."""
from __future__ import annotations

from pathlib import Path


def resolve(ref: str, env) -> Path:
    if ref.startswith("house:"):
        name = ref[len("house:"):]
        try:
            return Path(env.house_bots[name])
        except KeyError:
            known = ", ".join(sorted(env.house_bots)) or "none"
            raise ValueError(f"unknown house bot {name!r} for {env.name}; available: {known}") from None
    path = Path(ref)
    if not path.is_dir():
        raise ValueError(f"bot directory {ref!r} does not exist (use house:<name> or a path to a directory with agent.py)")
    if not (path / "agent.py").is_file():
        raise ValueError(f"{ref!r} has no agent.py; a bot directory must contain agent.py")
    return path
