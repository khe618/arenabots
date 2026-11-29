from arenabots.contract import Environment, Match
from arenabots.registry import available, get_env, register
from dummy_env import DummyEnv


def test_dummy_env_registers_and_plays():
    register(DummyEnv())
    assert "dummy" in available()
    env = get_env("dummy")
    assert isinstance(env, Environment)
    m = env.new_match(1)
    assert isinstance(m, Match)
    for _ in range(env.config.steps):
        assert not m.done
        m.step([env.noop_action, env.noop_action])
    assert m.done
    assert m.result().reason == "time"
    assert m.result().winner is None


def test_higher_score_wins():
    env = DummyEnv()
    m = env.new_match(1)
    for _ in range(env.config.steps):
        m.step([[1.0], [0.0]])
    assert m.result().winner == 0
    assert m.result().to_dict()["reason"] == "time"
