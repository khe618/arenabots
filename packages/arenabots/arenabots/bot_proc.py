"""BotProcess: run a bot host subprocess and talk to it with wall-clock budgets.

Bots are adversarial. A bot can reach its host's real protocol stdout (it runs in the same
process), so nothing it sends is trusted beyond what a well-behaved host would send:

- The referee never writes to a bot's stdin itself: a writer thread does, so a bot that stops
  reading can only block that thread, never the referee.
- At most one request is outstanding. Its reply is accepted only if it carries the request's
  step and arrived after the writer started writing that request (no replies sent ahead).
- A host answers each request with exactly one line, so a bot that sends more lines than it
  was sent requests (spoofed or flooded replies) is killed on the spot.
- Messages are stamped with their arrival time by the reader thread. A request's clock starts
  when the referee hands it over; only when the writer was idle at that moment (so the gap is
  just the writer thread waking up) does it start when the writer begins writing it. A bot that
  leaves an earlier request partly unread keeps the writer busy, and that time is its own; a
  request that cannot be delivered at all is a missed step charged its limit.
"""
from __future__ import annotations

import os
import queue
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

from arenabots import protocol

LOG_CAP_BYTES = 1_000_000
DEFAULT_LIMITS = {"as": 2 << 30, "nproc": 16, "fsize": 64 << 20, "nofile": 256}
# Math libraries a bot may use start one thread per core by default; a limited (sandboxed) bot
# gets one, so neither side can crowd the other off the shared CPUs with a thread pool.
THREAD_ENV = ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS")
_RLIMITS = {"as": "RLIMIT_AS", "nproc": "RLIMIT_NPROC", "fsize": "RLIMIT_FSIZE", "nofile": "RLIMIT_NOFILE"}
SPARE_LINES = 1  # the host may send an init error before it has read anything


class _Request:
    __slots__ = ("step", "written", "writer_idle")

    def __init__(self, step: int, writer_idle: bool):
        self.step = step
        self.written: float | None = None  # set by the writer thread just before it writes
        self.writer_idle = writer_idle  # nothing else was queued or being written at hand-over


def _primary_gid(user: str) -> int:
    import pwd  # POSIX only; run_as is refused on Windows before this is reached

    return pwd.getpwnam(user).pw_gid


def _child_env(run_as: str | None, limited: bool = False) -> dict[str, str]:
    """The bot's environment. A bot run as a sandbox user also gets no user site-packages, no
    .pyc writes and a HOME that does not exist (never root's). A limited bot (run with resource
    limits, i.e. in the ladder sandbox) gets single-threaded math libraries."""
    env = dict(os.environ, PYTHONUNBUFFERED="1")
    if run_as is not None:
        env.update(PYTHONNOUSERSITE="1", PYTHONDONTWRITEBYTECODE="1", HOME="/nonexistent")
    if limited:
        env.update({k: "1" for k in THREAD_ENV})
    return env


def join_cgroup(cgroup: str | os.PathLike | None, pid: int) -> bool:
    """Best effort: move `pid` into the cgroup v2 directory `cgroup`. False when it could not."""
    if cgroup is None:
        return False
    try:
        with open(os.path.join(cgroup, "cgroup.procs"), "w") as f:
            f.write(str(pid))
        return True
    except OSError:
        return False


class BotProcess:
    def __init__(self, bot_dir: Path, log_path: Path | None = None, *,
                 run_as: str | None = None, limits: dict[str, int] | None = None,
                 cgroup: str | os.PathLike | None = None):
        if run_as is not None and os.name == "nt":
            raise ValueError("run_as is only supported on POSIX")
        preexec = None
        if limits and os.name != "nt":
            unknown = set(limits) - set(_RLIMITS)
            if unknown:
                raise ValueError(f"unknown limit(s): {sorted(unknown)}")
            import resource

            pairs = [(getattr(resource, _RLIMITS[k]), int(v)) for k, v in limits.items()]

            def preexec() -> None:
                for res, v in pairs:
                    resource.setrlimit(res, (v, v))
        self.bot_dir = Path(bot_dir).resolve()
        self.log_path = Path(log_path) if log_path is not None else None
        self._q: queue.Queue = queue.Queue()  # (msg, or None for EOF; arrival time)
        self._peek = None  # an item from _q that arrived after the deadline last waited on
        self._wq: queue.Queue = queue.Queue()  # (request or None, line) for the writer; None stops it
        self._closed = False
        self._failed = False
        self._out: _Request | None = None  # the act request whose reply has not been accepted
        self._req = None  # (step, clock start, held-back line or None) between send_act and collect
        self._lines_in = 0  # lines received from the host (reader thread)
        self._lines_out = 0  # lines handed to the pipe (writer thread)
        self._enqueued = 0  # items put on _wq (referee thread only)
        self._written = 0  # items fully written, or abandoned on a write error (writer only)
        self._threads: list[threading.Thread] = []
        env = _child_env(run_as, limited=bool(limits))
        # Open the log here so a bad path surfaces to the caller instead of silently
        # leaving stderr undrained (which would block the child in print()).
        log_file = open(self.log_path, "wb") if self.log_path is not None else None
        try:
            self._proc = subprocess.Popen(
                [sys.executable, "-m", "arenabots.bot_host", str(self.bot_dir)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE if log_file is not None else subprocess.DEVNULL,
                bufsize=1,
                text=True,
                encoding="utf-8",
                env=env,
                cwd=str(self.bot_dir),  # keeps the referee's cwd off the bot's sys.path
                # Its own process group on POSIX, so _kill takes any children with it.
                start_new_session=os.name != "nt",
                # The user's primary group, not a group named like the user: not every image
                # has one (the Vercel sandbox's nobody user has no group named nobody).
                **({"user": run_as, "group": _primary_gid(run_as), "extra_groups": []}
                   if run_as is not None else {}),
                **({"preexec_fn": preexec} if preexec is not None else {}),
            )
        except BaseException:
            if log_file is not None:
                log_file.close()
            raise
        # Into its cgroup before the referee sends anything: exec has just happened, so the
        # interpreter is still starting and the bot's own code has not run yet.
        self.in_cgroup = join_cgroup(cgroup, self._proc.pid)
        self._writer = self._spawn(self._write_stdin)
        self._spawn(self._read_stdout)
        if log_file is not None:
            self._spawn(lambda: self._pump_stderr(log_file))

    def _spawn(self, target) -> threading.Thread:
        t = threading.Thread(target=target, daemon=True)
        t.start()
        self._threads.append(t)
        return t

    def _write_stdin(self) -> None:
        while True:
            item = self._wq.get()
            if item is None:
                return
            req, line = item
            if req is not None:
                req.written = time.perf_counter()
            self._lines_out += 1
            try:
                self._proc.stdin.write(line)
                self._proc.stdin.flush()
            except (OSError, ValueError):
                self._failed = True
                return
            finally:
                self._written += 1

    def _read_stdout(self) -> None:
        # Each message is stamped with its arrival time here, in the reader thread, so a bot is
        # charged up to when its reply reached the referee, not up to when the referee got round
        # to looking at it (it may be collecting the other bot's reply first).
        try:
            for line in self._proc.stdout:
                t = time.perf_counter()
                self._lines_in += 1
                if self._lines_in > self._lines_out + SPARE_LINES:
                    self._failed = True  # unsolicited lines: spoofing or flooding the protocol
                    try:
                        self._proc.kill()
                    except OSError:
                        pass
                    break
                msg = protocol.decode(line)
                if msg is not None:
                    self._q.put((msg, t))
        except (ValueError, OSError):
            pass
        self._q.put((None, time.perf_counter()))  # EOF sentinel

    def _pump_stderr(self, f) -> None:
        written = 0
        writing = True
        try:
            for chunk in iter(lambda: self._proc.stderr.buffer.read1(8192), b""):
                if writing and written < LOG_CAP_BYTES:
                    part = chunk[: LOG_CAP_BYTES - written]
                    try:
                        f.write(part)
                        f.flush()
                    except (ValueError, OSError):
                        writing = False  # keep draining so the child never blocks
                    written += len(part)
        except (ValueError, OSError):
            pass
        finally:
            try:
                f.close()
            except OSError:
                pass

    @property
    def alive(self) -> bool:
        return not self._failed and not self._closed and self._proc.poll() is None

    @property
    def _in_flight(self) -> int:
        return 0 if self._out is None else 1

    def _next(self, deadline: float):
        """Next (message, arrival) that arrived by `deadline`, or None. The queue is in arrival
        order, so the first item stamped after the deadline ends the wait (and is kept for the
        next one): a flooding bot cannot stretch a step past its deadline."""
        if self._peek is not None:
            item, self._peek = self._peek, None
        else:
            remaining = deadline - time.perf_counter()
            try:
                item = self._q.get(timeout=remaining) if remaining > 0 else self._q.get_nowait()
            except queue.Empty:
                return None
        if item[1] > deadline:
            self._peek = item
            return None
        return item

    def _wait(self, deadline: float, ready: bool = False):
        """(message, arrival) for READY (ready=True) or for the accepted reply to the outstanding
        request; None on timeout, EOF or an error message."""
        while True:
            item = self._next(deadline)
            if item is None:
                return None
            msg, t = item
            if msg is None:
                self._failed = True
                return None
            kind = msg.get("t")
            if kind == protocol.ERROR:
                self._failed = True
                self._kill()
                return None
            if ready:
                if kind == protocol.READY:
                    return item
                continue
            out = self._out
            if (kind == protocol.ACTION and out is not None and msg.get("i") == out.step
                    and out.written is not None and t >= out.written):
                self._out = None
                return item
            # anything else (a reply sent ahead of its request, another step) is discarded

    def start_and_reset(self, info: dict, budget_s: float) -> bool:
        deadline = time.perf_counter() + budget_s
        ok = False
        if self.alive:
            self._put(None, protocol.encode({"t": protocol.RESET, "info": info}))
            ok = self._wait(deadline, ready=True) is not None
        if not ok:
            self._failed = True
            self._kill()
        return ok

    def _put(self, req: _Request | None, line: str) -> None:
        self._enqueued += 1
        self._wq.put((req, line))

    def _hand_over(self, step: int, line: str) -> None:
        self._out = _Request(step, writer_idle=self._written == self._enqueued)
        self._put(self._out, line)

    def send_act(self, step: int, line: str) -> None:
        """Start step `step` without blocking: `line` is the already-encoded act request
        (protocol.encode_act). The step's deadline and the bot's clock run from now (the
        hand-over). If the writer was idle, the clock instead starts when it begins writing this
        request, so its wake-up is not charged; if it was still busy with an earlier request the
        bot has not drained, that wait is the bot's and is charged.

        At most one request is ever outstanding (a bot stuck in act stops reading stdin). If the
        previous reply has not arrived, the request is held back: collect() hands it over once
        the late reply is in, within this step's limit, or the step is missed."""
        self._req = None
        if not self.alive:
            return
        if self._out is not None:
            self._wait(time.perf_counter())  # take a late reply that has already arrived
        start = time.perf_counter()
        if self._out is not None:
            self._req = (step, start, line)
            return
        self._hand_over(step, line)
        self._req = (step, start, None)

    def collect(self, step: int, hard_limit_s: float) -> tuple[list | None, float]:
        """Reply to the request started by send_act(step, ...): (action or None, elapsed).
        elapsed runs from the hand-over (from the start of the write when the writer was idle at
        hand-over) to the reply arriving, capped at hard_limit_s when no (timely) reply came."""
        req, self._req = self._req, None
        if req is None or req[0] != step:
            return None, 0.0
        _, start, held = req
        start_at_write = None
        deadline = start + hard_limit_s

        def missed() -> tuple[None, float]:
            return None, min(max(0.0, time.perf_counter() - start), hard_limit_s)

        if held is not None:
            if self._wait(deadline) is None:  # the late reply to the previous request
                return missed()
            self._hand_over(step, held)
        else:
            start_at_write = self._out
        got = self._wait(deadline)
        if got is None:
            return missed()
        msg, t = got
        if (start_at_write is not None and start_at_write.writer_idle
                and start_at_write.written is not None):
            start = start_at_write.written
        elapsed = max(0.0, t - start)
        if not isinstance(msg.get("a"), list):
            return None, elapsed
        return msg["a"], elapsed

    def act(self, step: int, obs: dict, hard_limit_s: float) -> tuple[list | None, float]:
        """One blocking request: send_act + collect."""
        self.send_act(step, protocol.encode_act(step, obs))
        return self.collect(step, hard_limit_s)

    def _kill(self) -> None:
        """Kill the host and anything it started. On POSIX the whole process group goes,
        even after the host itself exited; on Windows the tree is found through the live
        host, so a child of a host that already exited is left (close() still returns)."""
        alive = self._proc.poll() is None
        if os.name != "nt":
            try:
                os.killpg(self._proc.pid, signal.SIGKILL)
            except OSError:
                pass
        elif alive:
            try:
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(self._proc.pid)],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
            except (OSError, subprocess.SubprocessError):
                pass
        if self._proc.poll() is None:
            try:
                self._proc.kill()
            except OSError:
                pass
        try:
            self._proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        # Only say bye if the bot is idle; the writer thread does the writing either way.
        if self._proc.poll() is None and self._out is None and not self._failed:
            self._put(None, protocol.encode({"t": protocol.BYE}))
            try:
                self._proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
        self._kill()  # a writer blocked on a full pipe now fails and exits
        self._wq.put(None)
        # Join each pipe's thread before closing its stream: closing a stream while its
        # thread is blocked reading waits on the stream's lock, and a surviving child of
        # the bot can hold a pipe open indefinitely. A stream whose thread is still
        # blocked is left open; its daemon thread ends when the last writer goes away.
        streams = [self._proc.stdin, self._proc.stdout, self._proc.stderr]
        for t, stream in zip(self._threads, streams):
            t.join(timeout=1)
            if stream and not t.is_alive():
                try:
                    stream.close()
                except (OSError, ValueError):
                    pass

    def __enter__(self) -> "BotProcess":
        return self

    def __exit__(self, *exc) -> None:
        self.close()
