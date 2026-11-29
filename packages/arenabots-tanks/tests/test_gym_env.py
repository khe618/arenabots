"""TanksGymEnv: a gymnasium view of one side of a Tanks match, opponent in-process."""
import importlib.util
import math

import numpy as np
import pytest
from gymnasium.utils.env_checker import check_env

from arenabots_tanks import ENV
from arenabots_tanks.game import TanksMatch
from arenabots_tanks.gym_env import OBS_SIZE, TanksGymEnv, flatten_obs


def test_passes_gymnasium_checker():
    check_env(TanksGymEnv(seed=0), skip_render_check=True)


def test_spaces():
    env = TanksGymEnv(seed=0)
    assert env.observation_space.shape == (35,) == (OBS_SIZE,)
    assert env.observation_space.dtype == np.float32
    assert env.action_space.shape == (4,)
    assert float(env.action_space.low.min()) == -1.0 and float(env.action_space.high.max()) == 1.0


def test_episode_ends_and_rewards_sum_sensibly():
    env = TanksGymEnv(seed=3)
    env.action_space.seed(3)
    obs, info = env.reset(seed=3)
    total, n = 0.0, 0
    while True:
        obs, r, terminated, truncated, info = env.step(env.action_space.sample())
        n += 1
        total += r
        if terminated or truncated:
            break
    assert n <= ENV.config.steps
    assert terminated != truncated  # KO or time, never both
    res = info["result"]
    side = info["side"]
    terminal = 0.0 if res["winner"] is None else (1.0 if res["winner"] == side else -1.0)
    assert info["terminal_reward"] == terminal
    h = res["stats"]["health"]
    shaped = ((100 - h[1 - side]) - (100 - h[side])) / 100
    assert total == pytest.approx(shaped + terminal, abs=1e-6)


def test_damage_reward_sign():
    """A hit dealt is +0.1, a hit taken is -0.1 (DAMAGE 10 / 100)."""
    env = TanksGymEnv(seed=1, side=0, opponent=lambda obs: [0.0, 0.0, 0.0, 0.0])
    env.reset(seed=1)
    env.match.health[1] -= 10.0
    _, r, *_ = env.step(np.zeros(4, dtype=np.float32))
    assert r == pytest.approx(0.1)
    env.match.health[0] -= 20.0
    _, r, *_ = env.step(np.zeros(4, dtype=np.float32))
    assert r == pytest.approx(-0.2)


def test_side_and_opponent_options():
    seen = []
    env = TanksGymEnv(opponent=lambda obs: seen.append(obs) or [0.0, 0.0, 0.0, 0.0], side=1, seed=0)
    _, info = env.reset(seed=0)
    assert info["side"] == 1
    env.step(env.action_space.sample())
    assert seen and set(seen[0]) == {"self", "enemy", "lidar", "events"}
    sides = {TanksGymEnv(seed=s).reset(seed=s)[1]["side"] for s in range(12)}
    assert sides == {0, 1}  # random per episode when side is None
    for name in ("house:random", "house:heuristic", str(ENV.house_bots["heuristic"])):
        e = TanksGymEnv(opponent=name, seed=0)
        e.reset(seed=0)
        e.step(e.action_space.sample())


def test_opponent_reset_info_has_no_seed():
    infos = []

    class Spy:
        def reset(self, info):
            infos.append(info)

        def act(self, obs):
            return [0.0, 0.0, 0.0, 0.0]

    env = TanksGymEnv(opponent=Spy(), seed=5)
    _, info = env.reset(seed=5)
    assert set(infos[0]) == {"side", "env", "env_version", "config", "action_size"}
    assert infos[0]["side"] == 1 - info["side"]
    assert "seed" not in str(infos[0])


def _template_flatten():
    path = ENV.templates["ppo"] / "agent.py"
    spec = importlib.util.spec_from_file_location("ppo_template_agent", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.flatten_obs


def test_flatten_matches_template_copy():
    tmpl = _template_flatten()
    rng = np.random.default_rng(0)
    m = TanksMatch(4)
    for i in range(20):
        obs = m.observe(i % 2)
        # a mix of real and random readings, so every slot is exercised
        obs = {k: [float(v) + float(rng.normal()) for v in vals] for k, vals in obs.items()}
        a, b = flatten_obs(obs), tmpl(obs)
        assert a.dtype == np.float32 and a.shape == (OBS_SIZE,)
        np.testing.assert_array_equal(a, np.asarray(b, dtype=np.float32))
        m.step([rng.uniform(-1, 1, 4).tolist(), rng.uniform(-1, 1, 4).tolist()])


def test_flatten_order():
    obs = {"self": list(range(10)), "enemy": list(range(10, 15)), "lidar": list(range(15, 31)),
           "events": list(range(31, 35))}
    np.testing.assert_array_equal(flatten_obs(obs), np.arange(35, dtype=np.float32))


def test_aim_bonus_is_opt_in_training_shaping():
    """aim_bonus (default 0, so the reward is exactly the documented one) pays per step
    while the enemy is visible, most when it is dead ahead of the barrel."""
    def run(bonus):
        env = TanksGymEnv(seed=0, side=0, opponent=lambda obs: [0.0, 0.0, 0.0, 0.0], aim_bonus=bonus)
        env.reset(seed=0)  # this layout has a clear line between (-2, 0) and (2, 0)
        m = env.match
        m.place(0, -2.0, 0.0, 0.0)
        m.place(1, 2.0, 0.0, math.pi)
        rewards = [env.step(np.zeros(4, dtype=np.float32))[1] for _ in range(5)]
        return rewards
    assert run(0.0) == [0.0] * 5
    r = run(0.01)
    assert r[-1] == pytest.approx(0.01, rel=0.2)  # visible, ~centred (after the sensor delay)


def test_approach_bonus_is_potential_based():
    """approach_bonus pays k per metre the gap closes (down to APPROACH_MIN_DIST) and takes
    the same back when it opens, so it cannot be farmed by driving back and forth."""
    from arenabots_tanks.gym_env import APPROACH_MIN_DIST

    env = TanksGymEnv(seed=0, side=0, opponent=lambda obs: [0.0, 0.0, 0.0, 0.0], approach_bonus=0.1)
    env.reset(seed=0)
    m = env.match
    m.place(0, -3.0, 0.0, 0.0)
    m.place(1, 3.0, 0.0, math.pi)
    env.step(np.zeros(4, dtype=np.float32))  # re-reads the gap after the teleport
    m.place(0, -2.0, 0.0, 0.0)
    _, r, *_ = env.step(np.zeros(4, dtype=np.float32))
    assert r == pytest.approx(0.1, abs=0.01)  # 1 m closer
    m.place(0, -3.0, 0.0, 0.0)
    _, r, *_ = env.step(np.zeros(4, dtype=np.float32))
    assert r == pytest.approx(-0.1, abs=0.01)
    m.place(0, 3.0 - APPROACH_MIN_DIST / 2, 0.0, 0.0)  # inside the floor: capped at it
    _, r, *_ = env.step(np.zeros(4, dtype=np.float32))
    assert r == pytest.approx(0.1 * (6.0 - APPROACH_MIN_DIST), abs=0.01)
    assert TanksGymEnv(seed=0).approach_bonus == 0.0


def test_blind_fire_cost_charges_only_unseen_fire():
    import numpy as np
    from arenabots_tanks.gym_env import TanksGymEnv

    def total(cost, fire):
        env = TanksGymEnv(opponent=lambda obs: [0.0, 0.0, 0.0, 0.0], seed=3, side=0,
                          blind_fire_cost=cost)
        env.reset(seed=3)
        out, blind = 0.0, 0
        for _ in range(40):
            seen = env._visible
            _, r, term, trunc, _ = env.step(np.array([0, 0, 0, fire], dtype=np.float32))
            out += r
            blind += (fire > 0 and not seen)
            if term or trunc:
                break
        return out, blind

    base, _ = total(0.0, 1.0)
    charged, blind = total(0.01, 1.0)
    assert np.isclose(base - charged, 0.01 * blind)
    held, _ = total(0.0, -1.0)
    held_charged, _ = total(0.01, -1.0)
    assert held == held_charged


def test_dir_opponent_runs_in_its_own_directory(tmp_path, monkeypatch):
    # Like the referee: the bot's directory is the working directory and on sys.path,
    # at load time and on every later call.
    bot = tmp_path / "bot"
    bot.mkdir()
    (bot / "weights.txt").write_text("0.5")
    (bot / "helper.py").write_text("SPEED = 0.25\n")
    (bot / "agent.py").write_text(
        "class Agent:\n"
        "    def __init__(self):\n"
        "        import helper\n"
        "        self.speed = helper.SPEED\n"
        "    def reset(self, info):\n"
        "        self.w = float(open('weights.txt').read())\n"
        "    def act(self, obs):\n"
        "        return [self.speed, float(open('weights.txt').read()), 0.0, 0.0]\n")
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    env = TanksGymEnv(opponent=str(bot), seed=0)
    env.reset()
    _, opp = env._opponents[0]
    assert opp.act({}) == [0.25, 0.5, 0.0, 0.0]
    import os
    assert os.getcwd() == str(elsewhere)  # restored after each call


def _write_bot(d, speed):
    d.mkdir()
    (d / "helper.py").write_text(f"SPEED = {speed}\n")
    (d / "agent.py").write_text(
        "from __future__ import annotations\n"
        "from dataclasses import dataclass\n"
        "import helper\n"
        "@dataclass\n"
        "class Cfg:\n"
        "    speed: float\n"
        "class Agent:\n"
        "    def reset(self, info):\n"
        "        pass\n"
        "    def act(self, obs):\n"
        "        import helper as h  # a lazy import must see this bot's own module\n"
        "        return [Cfg(helper.SPEED).speed, h.SPEED, 0.0, 0.0]\n")


def test_dir_opponents_keep_their_own_sibling_modules(tmp_path):
    _write_bot(tmp_path / "a", 0.25)
    _write_bot(tmp_path / "b", 0.75)
    import sys
    env = TanksGymEnv(opponent=[str(tmp_path / "a"), str(tmp_path / "b")], seed=0)
    (_, a), (_, b) = env._opponents
    assert a.act({}) == [0.25, 0.25, 0.0, 0.0]
    assert b.act({}) == [0.75, 0.75, 0.0, 0.0]
    assert a.act({}) == [0.25, 0.25, 0.0, 0.0]
    assert "helper" not in sys.modules  # bot-local modules do not leak out
