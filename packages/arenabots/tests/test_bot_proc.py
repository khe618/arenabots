import os
import time
from pathlib import Path

from arenabots.bot_proc import BotProcess

BOTS = Path(__file__).parent / "bots"
INFO = {"side": 0}


def pid_exists(pid: int) -> bool:
    if os.name == "nt":
        import ctypes

        h = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)  # QUERY_LIMITED_INFORMATION
        if not h:
            return False
        code = ctypes.c_ulong()
        ctypes.windll.kernel32.GetExitCodeProcess(h, ctypes.byref(code))
        ctypes.windll.kernel32.CloseHandle(h)
        return code.value == 259  # STILL_ACTIVE
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def test_good_bot_round_trip():
    with BotProcess(BOTS / "good", None) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        action, elapsed = bot.act(0, {"x": 1}, 1.0)
        assert action == [0.5]
        assert elapsed < 0.2


def test_prints_do_not_corrupt_protocol(tmp_path):
    log = tmp_path / "bot.log"
    with BotProcess(BOTS / "prints", log) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        for i in range(3):
            assert bot.act(i, {"step": i}, 1.0)[0] == [0.25]
    text = log.read_text()
    assert "debug init" in text and "debug reset" in text and "debug act" in text
    assert "c-level write to fd 1" in text


def test_hang_in_init_times_out_and_is_killed():
    bot = BotProcess(BOTS / "hang_init", None)
    pid = bot._proc.pid
    t0 = time.perf_counter()
    assert bot.start_and_reset(INFO, 0.5) is False
    assert time.perf_counter() - t0 < 1.5
    bot.close()
    bot.close()  # idempotent
    assert not pid_exists(pid)
    assert not bot.alive


def test_slow_step_returns_none_and_late_reply_is_discarded():
    with BotProcess(BOTS / "slow", None) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        action, elapsed = bot.act(0, {"step": 0}, 0.05)
        assert action is None
        assert 0.04 <= elapsed < 0.3
        action, _ = bot.act(1, {"step": 1}, 2.0)
        assert action == [1.0]


def test_crash_in_act_marks_dead(tmp_path):
    with BotProcess(BOTS / "crash_act", tmp_path / "log.txt") as bot:
        assert bot.start_and_reset(INFO, 5.0)
        action, _ = bot.act(0, {}, 2.0)
        assert action is None
        assert bot.alive is False
        assert bot.act(1, {}, 0.5)[0] is None  # safe after death


def test_relative_paths_resolve_to_bot_dir(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    with BotProcess(BOTS / "relpath", None) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        assert bot.act(0, {}, 1.0)[0] == [0.25]


def test_close_after_process_died_is_safe():
    bot = BotProcess(BOTS / "crash_act", None)
    pid = bot._proc.pid
    bot.start_and_reset(INFO, 5.0)
    bot.act(0, {}, 2.0)
    assert bot.alive is False
    bot.close()
    bot.close()
    assert not pid_exists(pid)


def test_hang_in_act_never_blocks_and_is_reaped():
    bot = BotProcess(BOTS / "hang_act", None)
    pid = bot._proc.pid
    assert bot.start_and_reset(INFO, 5.0)
    obs = {"x": [0.123456789] * 40}  # big enough that unread requests would fill the pipe
    t0 = time.perf_counter()
    for i in range(30):
        action, _ = bot.act(i, obs, 0.05)
        assert action is None
    assert time.perf_counter() - t0 < 4.0
    t1 = time.perf_counter()
    bot.close()
    assert time.perf_counter() - t1 < 2.5
    assert not pid_exists(pid)


def test_hang_in_reset_times_out_and_is_killed():
    bot = BotProcess(BOTS / "hang_reset", None)
    pid = bot._proc.pid
    t0 = time.perf_counter()
    assert bot.start_and_reset(INFO, 0.5) is False
    assert time.perf_counter() - t0 < 1.5
    bot.close()
    assert not pid_exists(pid)


def test_numpy_scalars_in_action_survive():
    with BotProcess(BOTS / "np32", None) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        assert bot.act(0, {}, 1.0)[0] == [0.5, -1.0]


def test_unwritable_log_path_raises(tmp_path):
    import pytest

    with pytest.raises(OSError):
        BotProcess(BOTS / "good", tmp_path / "missing_dir" / "bot.log")


def test_reply_is_judged_by_arrival_not_by_when_it_is_collected():
    """A reply that arrived inside the limit counts even if the referee collects it late (it
    may be busy collecting the other bot), and the charge is the bot's latency, not the wait."""
    from arenabots import protocol

    with BotProcess(BOTS / "good", None) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        bot.send_act(0, protocol.encode_act(0, {"x": 1}))
        time.sleep(0.2)
        action, elapsed = bot.collect(0, 0.05)
        assert action == [0.5]
        assert elapsed < 0.05


def test_held_back_request_is_sent_after_the_late_reply():
    """send_act never writes while a reply is outstanding; collect sends it once the late
    reply is in, all within the step's limit, and the charge starts at send_act."""
    from arenabots import protocol

    with BotProcess(BOTS / "slow", None) as bot:  # sleeps 0.2 s per act
        assert bot.start_and_reset(INFO, 5.0)
        bot.send_act(0, protocol.encode_act(0, {"step": 0}))
        assert bot.collect(0, 0.05) == (None, 0.05)  # timed out: charged the limit
        bot.send_act(1, protocol.encode_act(1, {"step": 1}))
        assert bot._in_flight == 1  # still the step-0 request: step 1 was held back
        action, elapsed = bot.collect(1, 2.0)
        assert action == [1.0]
        assert 0.25 <= elapsed < 1.0  # rest of the late reply + its own 0.2 s


def test_collect_without_send_is_safe():
    with BotProcess(BOTS / "good", None) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        assert bot.collect(3, 0.05) == (None, 0.0)
