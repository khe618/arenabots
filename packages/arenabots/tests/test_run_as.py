import os
import textwrap
from pathlib import Path

import pytest

from arenabots.bot_proc import DEFAULT_LIMITS, BotProcess

BOTS = Path(__file__).parent / "bots"
INFO = {"side": 0}
posix_only = pytest.mark.skipif(os.name == "nt", reason="POSIX only")


def _nobody():
    if os.name == "nt" or os.geteuid() != 0:
        return False
    import pwd

    try:
        pwd.getpwnam("nobody")
    except KeyError:
        return False
    return True


def _write_bot(path: Path, body: str) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    (path / "agent.py").write_text(textwrap.dedent(body))
    return path


@pytest.mark.skipif(os.name != "nt", reason="Windows only")
def test_run_as_rejected_on_windows():
    with pytest.raises(ValueError):
        BotProcess(BOTS / "good", run_as="nobody")


def test_default_limits_shape():
    assert set(DEFAULT_LIMITS) == {"as", "nproc", "fsize", "nofile"}


@pytest.mark.skipif(not _nobody(), reason="needs root and a user named nobody")
def test_run_as_and_limits_posix(tmp_path):
    import pwd

    uid = pwd.getpwnam("nobody").pw_uid
    # nobody must be able to read the bot and write the log; tmp_path may be private
    os.chmod(tmp_path, 0o755)
    bot_dir = _write_bot(tmp_path / "uidbot", """
        import os, sys
        class Agent:
            def reset(self, info):
                print("uid=%d" % os.getuid(), file=sys.stderr, flush=True)
            def act(self, obs):
                return [0.5]
    """)
    os.chmod(bot_dir, 0o755)
    os.chmod(bot_dir / "agent.py", 0o644)
    log = tmp_path / "bot.log"
    with BotProcess(bot_dir, log, run_as="nobody", limits=DEFAULT_LIMITS) as bot:
        assert bot.start_and_reset(INFO, 10.0)
        action, _ = bot.act(0, {"t": 0}, 5.0)
        assert action == [0.5]
    assert f"uid={uid}" in log.read_text()
    with BotProcess(BOTS / "good", None, run_as="nobody", limits=DEFAULT_LIMITS) as bot:
        assert bot.start_and_reset(INFO, 10.0)
        assert bot.act(0, {"t": 0}, 5.0)[0] == [0.5]


@posix_only
def test_limits_applied_posix(tmp_path):
    bot_dir = _write_bot(tmp_path / "forker", """
        import os, sys
        class Agent:
            def reset(self, info):
                try:
                    pid = os.fork()
                except OSError:
                    print("fork blocked", file=sys.stderr, flush=True)
                else:
                    if pid == 0:
                        os._exit(0)
                    os.waitpid(pid, 0)
                    print("fork allowed", file=sys.stderr, flush=True)
            def act(self, obs):
                return [0.0]
    """)
    log = tmp_path / "bot.log"
    with BotProcess(bot_dir, log, limits={"nproc": 1}) as bot:
        assert bot.start_and_reset(INFO, 10.0)
        bot.act(0, {"t": 0}, 5.0)
    assert "fork blocked" in log.read_text()
