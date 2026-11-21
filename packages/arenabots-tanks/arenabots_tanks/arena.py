"""Seeded, point-symmetric arena layouts (public generator; ladder seeds are secret)."""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from . import params as P

Block = tuple[float, float, float, float]  # (cx, cy, half_w, half_h)
Spawn = tuple[float, float, float]  # (x, y, yaw)


@dataclass
class Layout:
    blocks: list[Block]
    spawns: tuple[Spawn, Spawn]


def _spawns() -> tuple[Spawn, Spawn]:
    c = P.ARENA_SIZE / 2 - P.SPAWN_INSET
    return (-c, -c, math.atan2(c, c)), (c, c, math.atan2(-c, -c))


def _point_dist(b: Block, x: float, y: float) -> float:
    dx = max(abs(x - b[0]) - b[2], 0.0)
    dy = max(abs(y - b[1]) - b[3], 0.0)
    return math.hypot(dx, dy)


def _too_close(a: Block, b: Block, gap: float) -> bool:
    return abs(a[0] - b[0]) < a[2] + b[2] + gap and abs(a[1] - b[1]) < a[3] + b[3] + gap


def _fits(b: Block, placed: list[Block], spawns) -> bool:
    lim = P.ARENA_SIZE / 2 - P.BLOCK_WALL_MARGIN
    if abs(b[0]) + b[2] > lim or abs(b[1]) + b[3] > lim:
        return False
    mirror = (-b[0], -b[1], b[2], b[3])
    if _too_close(b, mirror, P.BLOCK_MIN_GAP):
        return False
    if any(_point_dist(b, sx, sy) < P.SPAWN_CLEARANCE for sx, sy, _ in spawns):
        return False
    return not any(_too_close(b, o, P.BLOCK_MIN_GAP) for o in placed)


def generate_layout(seed: int) -> Layout:
    """3-5 block pairs, each mirrored through the origin, clear of spawns and walls."""
    rng = np.random.default_rng(seed)
    spawns = _spawns()
    n_pairs = int(rng.integers(P.BLOCK_PAIRS_MIN, P.BLOCK_PAIRS_MAX + 1))
    lim = P.ARENA_SIZE / 2 - P.BLOCK_WALL_MARGIN
    blocks: list[Block] = []
    tries = 0
    while len(blocks) < 2 * n_pairs:
        tries += 1
        if tries > P.LAYOUT_MAX_TRIES:  # pragma: no cover - params leave ample room
            raise RuntimeError(f"could not place {n_pairs} block pairs for seed {seed}")
        hw, hh = (round(float(v), P.LAYOUT_DECIMALS)
                  for v in rng.uniform(P.BLOCK_HALF_MIN, P.BLOCK_HALF_MAX, 2))
        cx = round(float(rng.uniform(-lim + hw, lim - hw)), P.LAYOUT_DECIMALS)
        cy = round(float(rng.uniform(-lim + hh, lim - hh)), P.LAYOUT_DECIMALS)
        b = (cx, cy, hw, hh)
        if _fits(b, blocks, spawns):
            blocks += [b, (-cx + 0.0, -cy + 0.0, hw, hh)]
    return Layout(blocks=blocks, spawns=spawns)
