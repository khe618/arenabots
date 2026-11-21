"""BotProcess: run a bot host subprocess and talk to it with wall-clock budgets."""
from __future__ import annotations

import os
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

from arenabots import protocol

LOG_CAP_BYTES = 1_000_000


class BotProcess:
    def __init__(self, bot_dir: Path, log_path: Path | None = None):
        self.bot_dir = Path(bot_dir).resolve()
        self.log_path = Path(log_path) if log_path is not None else None
        self._q: queue.Queue = queue.Queue()
        self._closed = False
        self._failed = False
        self._in_flight = 0  # act requests sent whose reply has not been consumed yet
        self._req = None  # (step, clock start, held-back line or None) between send_act and collect
        self._threads: list[threading.Thread] = []
        env = dict(os.environ, PYTHONUNBUFFERED="1")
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
            )
        except BaseException:
            if log_file is not None:
                log_file.close()
            raise
        self._spawn(self._read_stdout)
        if log_file is not None:
            self._spawn(lambda: self._pump_stderr(log_file))

    def _spawn(self, target) -> None:
        t = threading.Thread(target=target, daemon=True)
        t.start()
        self._threads.append(t)

    def _read_stdout(self) -> None:
        # Each message is stamped with its arrival time here, in the reader thread, so a bot is
        # charged up to when its reply reached the referee, not up to when the referee got round
        # to looking at it (it may be collecting the other bot's reply first).
        try:
            for line in self._proc.stdout:
                t = time.perf_counter()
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

    def _write(self, line: str) -> float | None:
        """Write one encoded line; the perf_counter time it was fully handed over, or None."""
        try:
            self._proc.stdin.write(line)
            self._proc.stdin.flush()
            return time.perf_counter()
        except (OSError, ValueError):
            self._failed = True
            return None

    def _wait(self, want, deadline: float):
        """Next (message, arrival time) accepted by `want` that arrived by `deadline`, or None on
        timeout/EOF/error message. Messages already queued are examined even once the deadline
        has passed (they are judged by when they arrived, not when they are looked at)."""
        while True:
            remaining = deadline - time.perf_counter()
            try:
                item = self._q.get(timeout=remaining) if remaining > 0 else self._q.get_nowait()
            except queue.Empty:
                return None
            msg, t = item
            if msg is None:
                self._failed = True
                return None
            if msg.get("t") == protocol.ERROR:
                self._failed = True
                self._kill()
                return None
            if msg.get("t") == protocol.ACTION:
                self._in_flight = max(0, self._in_flight - 1)
            if want(msg):
                return (msg, t) if t <= deadline else None

    def start_and_reset(self, info: dict, budget_s: float) -> bool:
        deadline = time.perf_counter() + budget_s
        if self._write(protocol.encode({"t": protocol.RESET, "info": info})) is None:
            return False
        ok = self._wait(lambda m: m.get("t") == protocol.READY, deadline) is not None
        if not ok:
            self._failed = True
            self._kill()
        return ok

    def send_act(self, step: int, line: str) -> None:
        """Start step `step` without blocking: `line` is the already-encoded act request
        (protocol.encode_act). The bot's clock starts once the request is fully written.

        At most one request is ever in flight: a bot stuck in act stops reading stdin and a full
        pipe would block us. If the previous reply is still outstanding the request is held
        back and the clock starts now; collect() writes it once the late reply has arrived."""
        self._req = None
        if not self.alive:
            return
        if self._in_flight:
            self._wait(lambda m: False, float("-inf"))  # consume a late reply already queued
        if self._in_flight:
            self._req = (step, time.perf_counter(), line)
            return
        sent = self._write(line)
        if sent is None:
            return
        self._in_flight += 1
        self._req = (step, sent, None)

    def collect(self, step: int, hard_limit_s: float) -> tuple[list | None, float]:
        """Reply to the request started by send_act(step, ...): (action or None, elapsed).
        elapsed runs from the request being written to the reply arriving, capped at
        hard_limit_s when no (timely) reply came."""
        req, self._req = self._req, None
        if req is None or req[0] != step:
            return None, 0.0
        _, start, held = req
        deadline = start + hard_limit_s

        def missed() -> tuple[None, float]:
            return None, min(time.perf_counter() - start, hard_limit_s)

        if held is not None:
            if self._wait(lambda m: self._in_flight == 0, deadline) is None:
                return missed()
            if self._write(held) is None:
                return missed()
            self._in_flight += 1
        got = self._wait(lambda m: m.get("t") == protocol.ACTION and m.get("i") == step, deadline)
        if got is None:
            return missed()
        msg, t = got
        if not isinstance(msg.get("a"), list):
            return None, t - start
        return msg["a"], t - start

    def act(self, step: int, obs: dict, hard_limit_s: float) -> tuple[list | None, float]:
        """One blocking request: send_act + collect."""
        self.send_act(step, protocol.encode_act(step, obs))
        return self.collect(step, hard_limit_s)

    def _kill(self) -> None:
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
        # Only say bye if the bot is idle (reading stdin); otherwise the write could block.
        if self._proc.poll() is None and self._in_flight == 0 and not self._failed:
            try:
                self._proc.stdin.write(protocol.encode({"t": protocol.BYE}))
                self._proc.stdin.flush()
            except (OSError, ValueError):
                pass
            try:
                self._proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
        self._kill()
        for stream in (self._proc.stdin, self._proc.stdout, self._proc.stderr):
            try:
                if stream:
                    stream.close()
            except (OSError, ValueError):
                pass
        for t in self._threads:
            t.join(timeout=2)

    def __enter__(self) -> "BotProcess":
        return self

    def __exit__(self, *exc) -> None:
        self.close()
