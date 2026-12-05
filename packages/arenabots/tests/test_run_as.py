import os
import shutil
import sys
import tempfile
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
    assert DEFAULT_LIMITS == {"as": 2 << 30, "nproc": 64, "fsize": 64 << 20, "nofile": 256}


@pytest.fixture
def open_tmp():
    """A 0755 dir directly under /tmp: pytest's own tmp_path ancestors are 0700 when run as root,
    so another user could not reach it. The log is opened by the (root) parent, so nobody needs no
    write access."""
    d = Path(tempfile.mkdtemp(dir="/tmp" if os.name != "nt" else None))
    os.chmod(d, 0o755)
    try:
        yield d
    finally:
        shutil.rmtree(d, ignore_errors=True)


def _others_can_traverse(path: str) -> bool:
    """Heuristic: every directory on the way to `path` has o+x (and the leaf o+r)."""
    p = Path(path).resolve()
    chain = [p, *p.parents]
    if not os.stat(p).st_mode & 0o004:
        return False
    return all(os.stat(d).st_mode & 0o001 for d in chain)


def _copy_bot(src: Path, dst: Path) -> Path:
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("__pycache__"))
    os.chmod(dst.parent, 0o755)
    for d, _, files in os.walk(dst):
        os.chmod(d, 0o755)
        for f in files:
            os.chmod(os.path.join(d, f), 0o644)
    return dst


@pytest.mark.skipif(not _nobody(), reason="needs root and a user named nobody")
def test_run_as_and_limits_posix(open_tmp):
    tmp_path = open_tmp
    import pwd

    import arenabots

    for what, path in (("sys.prefix", sys.prefix), ("arenabots", Path(arenabots.__file__).parent)):
        if not _others_can_traverse(str(path)):
            pytest.skip(f"{what} ({path}) is not readable by other users, so nobody cannot run the bot host")
    uid = pwd.getpwnam("nobody").pw_uid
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
    good = _copy_bot(BOTS / "good", tmp_path / "good")
    with BotProcess(good, None, run_as="nobody", limits=DEFAULT_LIMITS) as bot:
        assert bot.start_and_reset(INFO, 10.0)
        assert bot.act(0, {"t": 0}, 5.0)[0] == [0.5]


@posix_only
def test_limits_applied_posix(open_tmp):
    tmp_path = open_tmp
    # root is exempt from RLIMIT_NPROC, so as root the bot must run as an unprivileged user
    run_as = None
    if os.geteuid() == 0:
        if not _nobody():
            pytest.skip("running as root without a user named nobody: RLIMIT_NPROC would not bind")
        run_as = "nobody"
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
    if run_as:
        os.chmod(bot_dir, 0o755)
        os.chmod(bot_dir / "agent.py", 0o644)
    with BotProcess(bot_dir, log, run_as=run_as, limits={"nproc": 1}) as bot:
        assert bot.start_and_reset(INFO, 10.0)
        bot.act(0, {"t": 0}, 5.0)
    assert "fork blocked" in log.read_text()
