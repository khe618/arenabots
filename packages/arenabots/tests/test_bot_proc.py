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


# --- adversarial bots: they reach the host's protocol stdout directly -------------------------

BIG_OBS = {"big": "x" * 200_000}  # far bigger than a pipe buffer


def test_reply_sent_ahead_of_its_request_is_discarded():
    """presend answers step 0 and also pre-sends step 1's reply before step 1 is asked. That
    reply predates the request, so it is dropped: step 1 times out (charged its limit) rather
    than being charged a negative time."""
    from arenabots import protocol

    with BotProcess(BOTS / "presend", None) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        action, elapsed = bot.act(0, {}, 1.0)
        assert action == [1.0] and 0.0 <= elapsed < 1.0
        time.sleep(0.1)  # step 1's pre-sent reply is long queued by now
        bot.send_act(1, protocol.encode_act(1, {}))
        assert bot.collect(1, 0.05) == (None, 0.05)
        assert bot.act(2, {}, 0.05) == (None, 0.05)


def test_spoofed_replies_get_the_bot_killed_and_never_block_the_referee():
    bot = BotProcess(BOTS / "spoof", None)
    pid = bot._proc.pid
    assert bot.start_and_reset(INFO, 5.0)
    t0 = time.perf_counter()
    for i in range(30):
        action, elapsed = bot.act(i, BIG_OBS, 0.05)
        assert action is None and 0.0 <= elapsed <= 0.05
    assert time.perf_counter() - t0 < 30 * 0.05 + 1.0
    assert not bot.alive
    bot.close()
    assert not pid_exists(pid)


def test_bot_that_stops_reading_stdin_never_blocks_the_referee():
    """deaf answers each step on a timer from a thread without reading its requests. Once a
    big request sits unread in the pipe only the writer thread is stuck: the next request cannot
    be delivered, so that step is missed and charged its full limit; the timer replies then
    outnumber the requests delivered and the bot is killed. close() still reaps it promptly."""
    bot = BotProcess(BOTS / "deaf", None)
    pid = bot._proc.pid
    assert bot.start_and_reset(INFO, 5.0)
    t0 = time.perf_counter()
    results = [bot.act(i, BIG_OBS, 0.05) for i in range(30)]
    assert time.perf_counter() - t0 < 30 * 0.05 + 1.0
    assert all(0.0 <= e <= 0.05 for _, e in results)
    assert (None, 0.05) in results  # the undeliverable request: missed, charged its limit
    assert not bot.alive
    t1 = time.perf_counter()
    bot.close()
    assert time.perf_counter() - t1 < 2.5
    assert not pid_exists(pid)


def test_flooding_bot_is_killed():
    bot = BotProcess(BOTS / "flood", None)
    pid = bot._proc.pid
    t0 = time.perf_counter()
    bot.start_and_reset(INFO, 2.0)
    bot.act(0, {}, 0.05)
    assert not bot.alive
    assert time.perf_counter() - t0 < 1.0
    bot.close()
    assert not pid_exists(pid)


def test_wait_stops_at_the_first_message_after_the_deadline():
    """The reply queue is in arrival order: a message stamped after the deadline ends the wait
    at once (however many follow it) and is kept for the next wait."""
    from arenabots import protocol

    with BotProcess(BOTS / "good", None) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        bot.send_act(0, protocol.encode_act(0, {}))
        time.sleep(0.2)  # the real reply is queued
        start = bot._req[1]
        bot._req = (0, start - 10.0, None)  # pretend the request went out 10 s ago
        t0 = time.perf_counter()
        assert bot.collect(0, 0.05) == (None, 0.05)  # its reply came after that deadline
        assert time.perf_counter() - t0 < 0.01
        assert bot._peek is not None and bot._peek[0]["i"] == 0  # kept, not dropped


def test_time_spent_not_draining_stdin_is_charged():
    """lagdrain answers each request at once but leaves its tail unread for 40 ms, so the
    writer is still busy with it when the next request is handed over. The next request's
    clock runs from the hand-over, so the withheld time is charged (about the wall time)."""
    obs = {"big": "x" * 50_000}
    with BotProcess(BOTS / "lagdrain", None) as bot:
        assert bot.start_and_reset(INFO, 5.0)
        t0 = time.perf_counter()
        charged = sum(bot.act(i, obs, 0.05)[1] for i in range(20))
        wall = time.perf_counter() - t0
        assert charged >= 0.6 * wall and charged >= 18 * 0.03, (charged, wall)


def _child_pid(log):
    import re
    for _ in range(50):
        m = re.search(r"child pid (\d+)", log.read_text(encoding="utf-8", errors="replace"))
        if m:
            return int(m.group(1))
        time.sleep(0.1)
    raise AssertionError("bot never logged its child's pid")


def test_close_is_bounded_when_a_child_holds_the_pipes(tmp_path):
    log = tmp_path / "bot.log"
    bot = BotProcess(BOTS / "spawner", log)
    assert bot.start_and_reset(INFO, 5.0)
    child = _child_pid(log)
    t = time.perf_counter()
    bot.close()  # the host exits on bye; its child would hold the stderr pipe for 8 s
    assert time.perf_counter() - t < 3.0
    assert not pid_exists(bot._proc.pid)
    if os.name != "nt":
        assert not pid_exists(child)  # the whole process group is killed
    elif pid_exists(child):
        os.kill(child, 9)


def test_kill_takes_the_bots_children_with_it(tmp_path):
    log = tmp_path / "bot.log"
    bot = BotProcess(BOTS / "spawner", log)
    assert bot.start_and_reset(INFO, 5.0)
    child = _child_pid(log)
    bot._kill()  # what a hang, spoof or forfeit triggers while the host is alive
    for _ in range(30):
        if not pid_exists(child):
            break
        time.sleep(0.1)
    assert not pid_exists(child)
    bot.close()


def test_child_env_isolated_and_local():
    from arenabots.bot_proc import _child_env
    local = _child_env(None)
    assert local["PYTHONUNBUFFERED"] == "1"
    assert local.get("HOME") == os.environ.get("HOME")
    assert "PYTHONNOUSERSITE" not in local or os.environ.get("PYTHONNOUSERSITE")
    iso = _child_env("arena0")
    assert iso["PYTHONUNBUFFERED"] == "1"
    assert iso["PYTHONNOUSERSITE"] == "1"
    assert iso["PYTHONDONTWRITEBYTECODE"] == "1"
    assert iso["HOME"] == "/nonexistent"


def test_child_env_limited_is_single_threaded():
    from arenabots.bot_proc import THREAD_ENV, _child_env
    limited = _child_env(None, limited=True)
    assert all(limited[k] == "1" for k in THREAD_ENV)
    assert "OPENBLAS_NUM_THREADS" in THREAD_ENV and "OMP_NUM_THREADS" in THREAD_ENV


def test_join_cgroup_writes_pid(tmp_path):
    from arenabots.bot_proc import join_cgroup
    (tmp_path / "cgroup.procs").write_text("")
    assert join_cgroup(tmp_path, 4242) is True
    assert (tmp_path / "cgroup.procs").read_text() == "4242"
    assert join_cgroup(tmp_path / "missing", 1) is False
    assert join_cgroup(None, 1) is False
