import dataclasses
import time
from pathlib import Path

import pytest

from arenabots.botref import resolve
from arenabots.referee import MatchOutcome, run_match, run_series
from arenabots.replay import read_replay
from dummy_env import DummyEnv

BOTS = Path(__file__).parent / "bots"


def make_env(**overrides):
    env = DummyEnv()
    env.config = dataclasses.replace(DummyEnv.config, **overrides)
    return env


def const_bot(tmp_path, value, name=None):
    d = tmp_path / (name or f"const_{value}")
    d.mkdir()
    (d / "agent.py").write_text(
        f"class Agent:\n    def reset(self, info): pass\n    def act(self, obs): return [{value}]\n"
    )
    return d


def test_better_bot_wins(tmp_path):
    env = DummyEnv()
    out = run_match(env, (const_bot(tmp_path, 1), const_bot(tmp_path, 0)), 5,
                    replay_path=tmp_path / "r.json.gz", log_dir=tmp_path / "logs")
    assert isinstance(out, MatchOutcome)
    assert out.result.winner == 0 and out.result.reason == "time"
    assert out.seed == 5 and out.forfeits == (False, False) and out.timeouts == (0, 0)
    doc = read_replay(tmp_path / "r.json.gz")
    assert len(doc["frames"]) == env.config.steps
    assert doc["meta"]["seed"] == 5 and doc["meta"]["env"] == "dummy"
    assert doc["meta"]["names"] == ["A", "B"]
    assert doc["result"]["winner"] == 0


def test_series_swaps_sides_and_reports_series_winner(tmp_path):
    one, zero = const_bot(tmp_path, 1), const_bot(tmp_path, 0)
    outs = run_series(DummyEnv(), (one, zero), [1, 2, 3, 4], out_dir=tmp_path / "out", names=("one", "zero"))
    assert [o.result.winner for o in outs] == [0, 0, 0, 0]
    assert [o.seed for o in outs] == [1, 2, 3, 4]
    # the replay of match 2 (index 1) has the winning bot on side 1
    doc = read_replay(outs[1].replay_path)
    assert doc["meta"]["names"] == ["zero", "one"]
    assert doc["result"]["winner"] == 1
    # per-bot figures are in series order too
    assert len(outs[1].bot_time_s) == 2
    assert [o.swapped for o in outs] == [False, True, False, True]


def test_bad_action_becomes_noop(tmp_path):
    out = run_match(DummyEnv(), (BOTS / "bad_action", BOTS / "good"), 1, replay_path=None, log_dir=None)
    assert out.forfeits == (False, False)
    # bad_action only ever contributes the noop (0.0); good adds 0.5 per step
    assert out.result.winner == 1
    assert "forfeits" not in out.result.stats


def test_hang_forfeits(tmp_path):
    env = make_env(reset_budget_s=1.0)
    t0 = time.perf_counter()
    out = run_match(env, (BOTS / "hang_init", BOTS / "good"), 1, replay_path=None, log_dir=None)
    assert time.perf_counter() - t0 < 1.0 + 2.0
    assert out.result.winner == 1 and out.result.reason == "forfeit"
    assert out.forfeits == (True, False)


def test_double_forfeit_is_draw(tmp_path):
    env = make_env(reset_budget_s=1.0)
    out = run_match(env, (BOTS / "hang_init", BOTS / "hang_init"), 1, replay_path=None, log_dir=None)
    assert out.result.winner is None and out.result.reason == "double_forfeit"
    assert out.forfeits == (True, True)


def test_crash_forfeits(tmp_path):
    out = run_match(DummyEnv(), (BOTS / "crash_act", BOTS / "good"), 1, replay_path=None, log_dir=None)
    assert out.result.winner == 1 and out.result.reason == "forfeit"


def test_hang_act_counts_timeout_and_forfeits_on_budget(tmp_path):
    env = make_env(step_hard_limit_s=0.1, match_budget_s=0.35)
    out = run_match(env, (BOTS / "hang_act", BOTS / "good"), 1, replay_path=None, log_dir=None)
    assert out.timeouts[0] >= 1 and out.forfeits == (True, False)
    assert out.result.winner == 1


def test_budget_exceeded_forfeits(tmp_path):
    env = make_env(match_budget_s=0.5)
    t0 = time.perf_counter()
    out = run_match(env, (BOTS / "slow", BOTS / "good"), 1, replay_path=tmp_path / "r.json.gz", log_dir=None)
    assert time.perf_counter() - t0 < 5.0
    assert out.forfeits == (True, False)
    assert out.result.winner == 1 and out.result.reason == "forfeit"
    assert out.bot_time_s[0] > 0.5
    assert len(read_replay(tmp_path / "r.json.gz")["frames"]) <= 3  # forfeit within about 3 steps


def test_seed_not_in_info(tmp_path):
    bot = tmp_path / "echo"
    bot.mkdir()
    (bot / "agent.py").write_text(
        "import json, sys\n"
        "class Agent:\n"
        "    def reset(self, info):\n"
        "        print('INFO ' + json.dumps(info), file=sys.stderr, flush=True)\n"
        "    def act(self, obs): return [0.5]\n"
    )
    logs = tmp_path / "logs"
    run_match(DummyEnv(), (bot, BOTS / "good"), 12345, replay_path=None, log_dir=logs)
    text = (logs / "bot0.log").read_text()
    assert "INFO" in text and '"seed"' not in text and "12345" not in text
    assert '"side": 0' in text and '"env": "dummy"' in text and '"action_size": 1' in text


def test_resolve_house_and_path_and_error(tmp_path):
    env = DummyEnv()
    env.house_bots = {"goody": BOTS / "good"}
    assert resolve("house:goody", env) == BOTS / "good"
    assert resolve(str(BOTS / "good"), env) == BOTS / "good"
    with pytest.raises(ValueError, match="goody"):
        resolve("house:nope", env)
    with pytest.raises(ValueError, match="agent.py"):
        resolve(str(tmp_path), env)
    with pytest.raises(ValueError, match="does_not_exist"):
        resolve(str(tmp_path / "does_not_exist"), env)


def _sleep_bot(tmp_path, name, secs):
    d = tmp_path / name
    d.mkdir()
    (d / "agent.py").write_text(
        "import time\n"
        "class Agent:\n"
        "    def reset(self, info): pass\n"
        f"    def act(self, obs):\n        time.sleep({secs})\n        return [1.0]\n"
    )
    return d


def test_both_bots_think_at_once_and_each_is_charged_its_own_time(tmp_path):
    """Requests go to both bots before either reply is awaited: two 50 ms bots take ~50 ms a
    step, not ~100 ms, and the quick bot is not charged for the slow one's thinking."""
    env = make_env(steps=20)
    slow, quick = _sleep_bot(tmp_path, "slow50", 0.05), const_bot(tmp_path, 1, "quick")
    t0 = time.perf_counter()
    out = run_match(env, (slow, _sleep_bot(tmp_path, "slow50b", 0.05)), 1, replay_path=None,
                    log_dir=None)
    wall = time.perf_counter() - t0
    assert out.forfeits == (False, False)
    assert all(0.9 <= t < 1.6 for t in out.bot_time_s), out.bot_time_s
    assert wall < 0.75 * sum(out.bot_time_s), (wall, out.bot_time_s)
    for order in ((slow, quick), (quick, slow)):
        out = run_match(env, order, 1, replay_path=None, log_dir=None)
        i_quick = order.index(quick)
        assert out.bot_time_s[i_quick] < 0.1, out.bot_time_s
        assert out.bot_time_s[1 - i_quick] >= 0.9, out.bot_time_s


def test_encoding_the_observation_is_not_charged(tmp_path, monkeypatch):
    from arenabots import protocol, referee

    real = protocol.encode_act

    def slow_encode(step, obs):
        time.sleep(0.01)
        return real(step, obs)

    monkeypatch.setattr(referee.protocol, "encode_act", slow_encode)
    out = run_match(make_env(steps=20), (BOTS / "good", BOTS / "good"), 1, replay_path=None,
                    log_dir=None)
    assert out.forfeits == (False, False)
    assert max(out.bot_time_s) < 0.1, out.bot_time_s  # 20 steps x 10 ms encode = 0.2 s each


@pytest.mark.parametrize("bad", ["presend", "spoof", "deaf", "flood"])
def test_adversarial_bots_gain_nothing_and_forfeit(bad):
    """Bots that write to the protocol stdout themselves (replies sent ahead, spoofed or
    flooded lines, never reading stdin) forfeit within a bounded time, never with a negative
    charge, and the opponent wins."""
    env = make_env(steps=200, step_hard_limit_s=0.05, match_budget_s=0.3)
    t0 = time.perf_counter()
    out = run_match(env, (BOTS / bad, BOTS / "good"), 1, replay_path=None, log_dir=None)
    assert time.perf_counter() - t0 < 10.0
    assert out.forfeits == (True, False) and out.result.winner == 1
    assert 0.0 <= out.bot_time_s[0] <= env.config.match_budget_s + env.config.step_hard_limit_s


def test_bot_withholding_stdin_forfeits_on_budget():
    """lagdrain gets its replies in on time, but the time it leaves requests unread is
    charged, so it runs out of match budget (it used to play on charged almost nothing)."""
    env = make_env(steps=100, step_hard_limit_s=0.05, match_budget_s=0.3)
    big = {"big": "x" * 50_000}
    real_observe = env.new_match

    def new_match(seed):
        m = real_observe(seed)
        obs = m.observe
        m.observe = lambda side: dict(obs(side), **big)
        return m

    env.new_match = new_match
    out = run_match(env, (BOTS / "lagdrain", BOTS / "good"), 1, replay_path=None, log_dir=None)
    assert out.forfeits == (True, False) and out.result.winner == 1
    assert out.bot_time_s[0] > env.config.match_budget_s
