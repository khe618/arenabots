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
        self.bot_dir = Path(bot_dir)
        self.log_path = Path(log_path) if log_path is not None else None
        self._q: queue.Queue = queue.Queue()
        self._closed = False
        self._failed = False
        self._threads: list[threading.Thread] = []
        env = dict(os.environ, PYTHONUNBUFFERED="1")
        self._proc = subprocess.Popen(
            [sys.executable, "-m", "arenabots.bot_host", str(self.bot_dir)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE if self.log_path is not None else subprocess.DEVNULL,
            bufsize=1,
            text=True,
            encoding="utf-8",
            env=env,
        )
        self._spawn(self._read_stdout)
        if self.log_path is not None:
            self._spawn(self._pump_stderr)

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

    def _pump_stderr(self) -> None:
        written = 0
        try:
            with open(self.log_path, "wb") as f:
                for chunk in iter(lambda: self._proc.stderr.buffer.read1(8192), b""):
                    if written < LOG_CAP_BYTES:
                        part = chunk[: LOG_CAP_BYTES - written]
                        f.write(part)
                        f.flush()
                        written += len(part)
        except (ValueError, OSError):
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
        if not self.alive or not self._send({"t": protocol.ACT, "i": step, "obs": obs}):
            return None, time.perf_counter() - start
        msg = self._wait(
            lambda m: m.get("t") == protocol.ACTION and m.get("i") == step, start + hard_limit_s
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
        if self._proc.poll() is None:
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
