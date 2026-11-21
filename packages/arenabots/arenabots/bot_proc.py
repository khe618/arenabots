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
        try:
            for line in self._proc.stdout:
                msg = protocol.decode(line)
                if msg is not None:
                    self._q.put(msg)
        except (ValueError, OSError):
            pass
        self._q.put(None)  # EOF sentinel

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

    def _send(self, msg: dict) -> bool:
        try:
            self._proc.stdin.write(protocol.encode(msg))
            self._proc.stdin.flush()
            return True
        except (OSError, ValueError):
            self._failed = True
            return False

    def _wait(self, want, deadline: float):
        """Next message accepted by `want`, or None on timeout/EOF/error message."""
        while True:
            remaining = deadline - time.perf_counter()
            if remaining <= 0:
                return None
            try:
                msg = self._q.get(timeout=remaining)
            except queue.Empty:
                return None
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
                return msg

    def start_and_reset(self, info: dict, budget_s: float) -> bool:
        deadline = time.perf_counter() + budget_s
        if not self._send({"t": protocol.RESET, "info": info}):
            return False
        ok = self._wait(lambda m: m.get("t") == protocol.READY, deadline) is not None
        if not ok:
            self._failed = True
            self._kill()
        return ok

    def act(self, step: int, obs: dict, hard_limit_s: float) -> tuple[list | None, float]:
        start = time.perf_counter()
        if not self.alive:
            return None, 0.0
        deadline = start + hard_limit_s
        # Never write while a previous request is unanswered: a bot stuck in act stops reading
        # stdin and a full pipe would block us. Wait (within this step's budget) for its late reply.
        if self._in_flight and self._wait(lambda m: self._in_flight == 0, deadline) is None:
            return None, time.perf_counter() - start
        if not self._send({"t": protocol.ACT, "i": step, "obs": obs}):
            return None, time.perf_counter() - start
        self._in_flight += 1
        msg = self._wait(
            lambda m: m.get("t") == protocol.ACTION and m.get("i") == step, deadline
        )
        elapsed = time.perf_counter() - start
        if msg is None or not isinstance(msg.get("a"), list):
            return None, elapsed
        return msg["a"], elapsed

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
