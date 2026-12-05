"""Generic match loop: budgets, forfeits and series. Knows nothing about any environment."""
from __future__ import annotations

import threading
import time
from dataclasses import asdict, dataclass
from pathlib import Path

from . import protocol
from .bot_proc import BotProcess
from .contract import MatchResult
from .replay import write_replay


@dataclass
class MatchOutcome:
    """Outcome of one match. ``bot_time_s``, ``timeouts``, ``forfeits`` and ``result.winner``
    are in series order (0 = first bot passed in) when produced by run_series; ``result.stats``
    and the replay are always in side terms (``swapped`` tells how to map them)."""

    result: MatchResult
    seed: int
    bot_time_s: tuple[float, float]
    timeouts: tuple[int, int]
    forfeits: tuple[bool, bool]
    sim_time_s: float
    replay_path: Path | None
    swapped: bool = False  # series only: True when the series' first bot played side 1


def _start_bots(bots, infos, budget_s) -> list[bool]:
    """Reset both bots concurrently so a double hang costs one budget, not two."""
    ok = [False, False]

    def go(i):
        ok[i] = bots[i].start_and_reset(infos[i], budget_s)

    threads = [threading.Thread(target=go, args=(i,), daemon=True) for i in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return ok


def run_match(env, bot_dirs, seed: int, *, replay_path: Path | None, log_dir: Path | None,
              names: tuple[str, str] = ("A", "B"),
              run_as: tuple[str | None, str | None] = (None, None),
              limits: dict[str, int] | None = None,
              include_seed: bool = True,
              cgroups: tuple = (None, None)) -> MatchOutcome:
    cfg = env.config
    match = env.new_match(seed)
    total = [0.0, 0.0]
    timeouts = [0, 0]
    forfeits = [False, False]
    frames: list[dict] = []
    sim = 0.0
    bots: list[BotProcess] = []
    if log_dir is not None:
        Path(log_dir).mkdir(parents=True, exist_ok=True)

    def forfeit(side: int) -> None:
        forfeits[side] = True
        bots[side].close()

    try:
        for side in (0, 1):
            log = Path(log_dir) / f"bot{side}.log" if log_dir is not None else None
            bots.append(BotProcess(bot_dirs[side], log, run_as=run_as[side], limits=limits,
                                   cgroup=cgroups[side]))
        infos = [
            {"side": s, "env": env.name, "env_version": env.version, "config": asdict(cfg),
             "action_size": env.action_size}
            for s in (0, 1)
        ]
        for side, ok in enumerate(_start_bots(bots, infos, cfg.reset_budget_s)):
            if not ok:
                forfeit(side)

        step = 0
        while not any(forfeits) and not match.done:
            t0 = time.perf_counter()
            obs = [match.observe(0), match.observe(1)]
            sim += time.perf_counter() - t0
            # Both sides alike: encode both requests (off the clock), send both, then collect
            # both replies before doing any other work. Each bot is charged from its request
            # being written to its reply arriving (stamped by its reader thread). Which side goes
            # first alternates by step so the residual cost of going second (a reader thread
            # waiting for the GIL to stamp its reply) is shared evenly.
            order = (0, 1) if step % 2 == 0 else (1, 0)
            lines = [protocol.encode_act(step, obs[side]) for side in (0, 1)]
            for side in order:
                bots[side].send_act(step, lines[side])
            replies = [None, None]
            for side in order:
                replies[side] = bots[side].collect(step, cfg.step_hard_limit_s)
            actions = []
            for side in (0, 1):
                raw, elapsed = replies[side]
                total[side] += elapsed
                timed_out = elapsed >= cfg.step_hard_limit_s
                if timed_out:
                    timeouts[side] += 1
                    raw = None
                try:
                    action = env.sanitize_action(raw) if raw is not None else None
                except Exception:  # a bot-supplied value must never crash the referee
                    action = None
                actions.append(action if action is not None else list(env.noop_action))
                if not bots[side].alive or total[side] > cfg.match_budget_s:
                    forfeit(side)
            if any(forfeits):
                break
            t0 = time.perf_counter()
            match.step(actions)
            frames.append(match.frame())
            sim += time.perf_counter() - t0
            step += 1

        if all(forfeits):
            result = MatchResult(None, "double_forfeit", {})
        elif any(forfeits):
            result = MatchResult(1 if forfeits[0] else 0, "forfeit", {})
        else:
            result = match.result()

        out_path = Path(replay_path) if replay_path is not None else None
        if out_path is not None:
            meta = {
                "env": env.name, "env_version": env.version, "replay_schema": env.replay_schema,
                "names": list(names), "config": asdict(cfg),
                "bot_time_s": list(total), "timeouts": list(timeouts),
            }
            if include_seed:
                meta["seed"] = seed
            write_replay(out_path, match.header(), frames, result, meta)
        return MatchOutcome(result, seed, (total[0], total[1]), (timeouts[0], timeouts[1]),
                            (forfeits[0], forfeits[1]), sim, out_path)
    finally:
        for b in bots:
            b.close()


def run_series_match(env, bot_dirs, k: int, seed: int, *, out_dir: Path | None,
                     names: tuple[str, str] = ("A", "B"),
                     run_as: tuple[str | None, str | None] = (None, None),
                     limits: dict[str, int] | None = None,
                     replay_path: Path | None = None,
                     include_seed: bool = True,
                     cgroups: tuple = (None, None)) -> MatchOutcome:
    """Match k (0-based) of a series; swaps sides when k is odd; outcome in series order.
    ``bot_dirs`` is indexed by series order; ``run_as`` and ``cgroups`` by side."""
    swap = k % 2 == 1
    order = series_sides(k)  # order[side] = series index playing that side
    replay = log = None
    if out_dir is not None:
        replay = Path(out_dir) / f"match_{k + 1}.json.gz"
        log = Path(out_dir) / "logs" / f"match_{k + 1}"
    if replay_path is not None:
        replay = Path(replay_path)
    o = run_match(env, (bot_dirs[order[0]], bot_dirs[order[1]]), seed, replay_path=replay,
                  log_dir=log, names=(names[order[0]], names[order[1]]),
                  run_as=run_as, limits=limits, include_seed=include_seed, cgroups=cgroups)
    o.swapped = swap
    if swap:
        r = o.result
        if r.winner is not None:
            r.winner = 1 - r.winner
        o.bot_time_s = o.bot_time_s[::-1]
        o.timeouts = o.timeouts[::-1]
        o.forfeits = o.forfeits[::-1]
    return o


def series_sides(k: int) -> tuple[int, int]:
    """order[side] = series index (0 = first bot) playing that side in match k (0-based)."""
    return (1, 0) if k % 2 == 1 else (0, 1)


def run_series(env, bot_dirs, seeds: list[int], *, out_dir: Path | None,
               names: tuple[str, str] = ("A", "B"),
               run_as: tuple[str | None, str | None] = (None, None),
               limits: dict[str, int] | None = None) -> list[MatchOutcome]:
    """Match k swaps sides when k is odd; outcomes are reported in series order (0 = first bot).
    run_as is by side (side 0 always runs as run_as[0], whichever bot is on it)."""
    return [run_series_match(env, bot_dirs, k, seed, out_dir=out_dir, names=names,
                             run_as=run_as, limits=limits)
            for k, seed in enumerate(seeds)]
