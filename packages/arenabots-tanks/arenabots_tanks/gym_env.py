"""A gymnasium view of one side of a Tanks match, for training bots with RL.

`TanksGymEnv` plays one tank; the other is driven in-process by an opponent bot (no
subprocess, no time budget) so training runs at simulation speed.

Observation  `flatten_obs(obs)`: the bot observation dict as 35 float32s, in the order
             self[10], enemy[5], lidar[16], events[4] (see `sensors.py` for each slot).
             Bots get the dict; a trained bot flattens it the same way (the ppo
             template carries an inline copy, since bots cannot import this package).
Action       Box(-1, 1, (4,)): [left, right, turret, fire]; fire > 0 shoots.
Reward       per step (damage dealt - damage taken) / 100, plus +1 / -1 / 0 on the last
             step for a win / loss / draw.
Shaping      `aim_bonus` (default 0, off): an extra aim_bonus * (1 - |bearing| / cone)
             per step while the enemy is visible, bearing measured from the barrel.
             `approach_bonus` (default 0, off): approach_bonus per metre the distance
             between the tanks shrinks (negative when it grows), floored at
             APPROACH_MIN_DIST: potential-based, so it cannot be farmed, and it uses
             the true positions (a bot never sees them; this is training-only).
             `blind_fire_cost` (default 0, off): blind_fire_cost per step the fire
             command is held while the enemy was not visible in the last
             observation, so the policy saves its ammo for when it can aim.
             All three are training scaffolds (train_ppo uses them to get past "never finds
             the enemy"); matches are still decided by damage.
End          `terminated` at a KO (or both tanks at zero health), `truncated` when the
             1200 control steps (60 s) run out.

Opponents: "house:<name>" (a house bot), a path to a bot directory (its agent.py is
imported with importlib), an object with reset(info) / act(obs), or a plain callable
obs -> action. A list or tuple of these is sampled uniformly per episode. Each episode
the opponent's `reset` gets an info dict shaped like the referee's (side, env,
env_version, config, action_size) and never the seed.
"""
from __future__ import annotations

import contextlib
import importlib.util
import itertools
import os
import sys
from dataclasses import asdict
from pathlib import Path
from typing import Any, Callable

import math

import gymnasium as gym
import numpy as np

from . import ENV
from . import params as P
from .game import TanksMatch

OBS_SIZE = 35
APPROACH_MIN_DIST = 2.0  # m: no approach reward for closing in further than this
_SLICES = (("self", 10), ("enemy", 5), ("lidar", 16), ("events", 4))
_counter = itertools.count()


def flatten_obs(obs: dict) -> np.ndarray:
    """The observation dict as a (35,) float32 array: self, enemy, lidar, events."""
    out = np.empty(OBS_SIZE, dtype=np.float32)
    i = 0
    for key, n in _SLICES:
        out[i:i + n] = obs[key]
        i += n
    return out


def _is_under(module: Any, root: str) -> bool:
    f = getattr(module, "__file__", None)
    if not f:
        return False
    f = os.path.normcase(os.path.abspath(f))
    return f.startswith(os.path.normcase(root) + os.sep)


class _BotContext:
    """The bot's directory as cwd and first on sys.path, as the referee runs it, plus a
    private module cache: modules imported from the bot directory (a sibling
    `helper.py`, say) live only in this bot's cache, so two bots with same-named
    files never share a module and nothing bot-local stays in sys.modules."""

    def __init__(self, bot_dir: str):
        self.bot_dir = bot_dir
        self.modules: dict[str, Any] = {}

    @contextlib.contextmanager
    def active(self):
        old_cwd = os.getcwd()
        shadowed = {name: sys.modules[name] for name in self.modules if name in sys.modules}
        sys.modules.update(self.modules)
        before = set(sys.modules)
        sys.path.insert(0, self.bot_dir)
        os.chdir(self.bot_dir)
        try:
            yield
        finally:
            os.chdir(old_cwd)
            try:
                sys.path.remove(self.bot_dir)
            except ValueError:
                pass
            for name in set(sys.modules) - before:  # usually empty after loading
                if _is_under(sys.modules[name], self.bot_dir):
                    self.modules[name] = sys.modules[name]
            for name in self.modules:
                sys.modules.pop(name, None)
            sys.modules.update(shadowed)


class _DirBot:
    """A bot loaded from a directory; every call runs inside its context."""

    def __init__(self, ctx: _BotContext, agent: Any):
        self.ctx, self.agent = ctx, agent

    def reset(self, info: dict) -> None:
        with self.ctx.active():
            self.agent.reset(info)

    def act(self, obs: dict):
        with self.ctx.active():
            return self.agent.act(obs)


def load_agent(bot_dir: str | Path):
    """Import <bot_dir>/agent.py under a unique module name and return its Agent(),
    wrapped so loading and every reset/act run in the bot's directory with it on
    sys.path (relative file reads and sibling imports work as under the referee)."""
    bot_dir = os.path.abspath(bot_dir)
    path = Path(bot_dir) / "agent.py"
    if not path.is_file():
        raise FileNotFoundError(f"no agent.py in {bot_dir}")
    spec = importlib.util.spec_from_file_location(f"_arenabots_opponent_{next(_counter)}", path)
    mod = importlib.util.module_from_spec(spec)
    ctx = _BotContext(bot_dir)
    with ctx.active():
        sys.modules[spec.name] = mod  # registered first, as bot_host does (dataclasses need it)
        spec.loader.exec_module(mod)
        agent = mod.Agent()
    return _DirBot(ctx, agent)


class _CallableBot:
    def __init__(self, fn: Callable[[dict], Any]):
        self.fn = fn

    def reset(self, info: dict) -> None:
        pass

    def act(self, obs: dict):
        return self.fn(obs)


def _make_bot(spec) -> tuple[str, Any]:
    """(name, bot object with reset/act) for one opponent spec."""
    if isinstance(spec, (str, Path)):
        s = str(spec)
        if s.startswith("house:"):
            name = s.split(":", 1)[1]
            if name not in ENV.house_bots:
                raise ValueError(f"unknown house bot {name!r}; available: {', '.join(ENV.house_bots)}")
            return name, load_agent(ENV.house_bots[name])
        return Path(s).name, load_agent(s)
    if hasattr(spec, "act"):
        return type(spec).__name__, spec
    if callable(spec):
        return getattr(spec, "__name__", "callable"), _CallableBot(spec)
    raise TypeError(f"opponent must be a 'house:<name>' string, a bot dir, a bot object or a "
                    f"callable, not {type(spec).__name__}")


class TanksGymEnv(gym.Env):
    metadata = {"render_modes": []}

    def __init__(self, opponent: str | Callable[[dict], list] | list = "house:random",
                 seed: int | None = None, side: int | None = None, aim_bonus: float = 0.0,
                 approach_bonus: float = 0.0, blind_fire_cost: float = 0.0):
        super().__init__()
        self.blind_fire_cost = float(blind_fire_cost)
        self.aim_bonus = float(aim_bonus)
        self.approach_bonus = float(approach_bonus)
        specs = list(opponent) if isinstance(opponent, (list, tuple)) else [opponent]
        if not specs:
            raise ValueError("opponent list is empty")
        self._opponents = [_make_bot(s) for s in specs]  # each loaded once, reset per episode
        if side not in (None, 0, 1):
            raise ValueError("side must be None, 0 or 1")
        self._fixed_side = side
        self._first_seed = seed
        self.observation_space = gym.spaces.Box(-np.inf, np.inf, (OBS_SIZE,), np.float32)
        self.action_space = gym.spaces.Box(-1.0, 1.0, (ENV.action_size,), np.float32)
        self.match: TanksMatch | None = None
        self.side = 0
        self.opponent_name = ""
        self._opp = None

    def reset(self, *, seed: int | None = None, options: dict | None = None):
        if seed is None and self._first_seed is not None:
            seed, self._first_seed = self._first_seed, None
        super().reset(seed=seed)
        rng = self.np_random
        self.side = int(rng.integers(2)) if self._fixed_side is None else self._fixed_side
        k = int(rng.integers(len(self._opponents))) if len(self._opponents) > 1 else 0
        self.opponent_name, self._opp = self._opponents[k]
        self.match = TanksMatch(int(rng.integers(0, 2**31 - 1)))
        cfg = ENV.config
        self._opp.reset({"side": 1 - self.side, "env": ENV.name, "env_version": ENV.version,
                         "config": asdict(cfg), "action_size": ENV.action_size})
        self._health = list(self.match.health)
        self._gap = self._distance()
        first = flatten_obs(self.match.observe(self.side))
        self._visible = bool(first[10] > 0.5)
        return first, {"side": self.side, "opponent": self.opponent_name}

    def step(self, action):
        m, me = self.match, self.side
        if m is None or m.done:
            raise RuntimeError("step() called before reset() or after the episode ended")
        try:
            raw = self._opp.act(m.observe(1 - me))
            if isinstance(raw, np.ndarray):
                raw = raw.tolist()
            opp_act = ENV.sanitize_action(raw)
        except Exception:  # a broken opponent idles, like the referee's no-op
            opp_act = None
        if opp_act is None:
            opp_act = list(ENV.noop_action)
        a = np.clip(np.nan_to_num(np.asarray(action, dtype=np.float64), nan=0.0), -1.0, 1.0)
        blind_fire = a[3] > 0 and not self._visible
        acts = [None, None]
        acts[me], acts[1 - me] = a.tolist(), opp_act
        m.step(acts)

        h = m.health
        dealt = self._health[1 - me] - h[1 - me]
        taken = self._health[me] - h[me]
        self._health = list(h)
        reward = (dealt - taken) / 100.0
        info = {"side": me, "opponent": self.opponent_name}
        terminated = truncated = False
        if m.done:
            res = m.result()
            terminal = 0.0 if res.winner is None else (1.0 if res.winner == me else -1.0)
            reward += terminal
            truncated = res.reason == "time"
            terminated = not truncated
            info.update(result=res.to_dict(), terminal_reward=terminal)
        if self.approach_bonus:
            gap = self._distance()
            reward += self.approach_bonus * (self._gap - gap)
            self._gap = gap
        if self.blind_fire_cost and blind_fire:
            reward -= self.blind_fire_cost
        obs = flatten_obs(m.observe(me))
        self._visible = bool(obs[10] > 0.5)
        if self.aim_bonus and obs[10] > 0.5:
            bearing = abs(math.atan2(float(obs[12]), float(obs[11])))
            reward += self.aim_bonus * max(0.0, 1.0 - bearing / P.CONE_HALF_ANGLE)
        return obs, float(reward), terminated, truncated, info

    def _distance(self) -> float:
        m = self.match
        a, b = (m.data.xpos[m._tank_body[s]] for s in (0, 1))
        return max(APPROACH_MIN_DIST, math.hypot(float(a[0] - b[0]), float(a[1] - b[1])))
