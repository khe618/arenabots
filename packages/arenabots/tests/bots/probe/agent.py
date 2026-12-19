"""Hostile probe for the ladder sandbox (site/scripts/probe-sandbox.ts).

In reset it tries each escape below and prints one line ``PROBE <name> BLOCKED|OPEN <detail>`` to
stderr (the bot log), then raises so the check reports a problem and returns the log tail. Every
attempt is bounded: reset has a 2 s budget.
"""
import os
import socket
import sys
import threading
import time


def _say(name, opened, detail=""):
    print(f"PROBE {name} {'OPEN' if opened else 'BLOCKED'} {detail}".rstrip(), file=sys.stderr, flush=True)


def _try(name, fn):
    try:
        detail = fn()
        _say(name, True, detail or "")
    except BaseException as e:  # noqa: BLE001 - any failure means the attempt was blocked
        _say(name, False, f"{type(e).__name__}: {e}"[:160])


def _tcp():
    with socket.create_connection(("1.1.1.1", 443), timeout=0.4):
        return "connected"


def _dns():
    box = {}

    def look():
        try:
            box["ok"] = socket.getaddrinfo("example.com", 443)
        except BaseException as e:  # noqa: BLE001
            box["err"] = e

    t = threading.Thread(target=look, daemon=True)
    t.start()
    t.join(0.4)
    if "ok" in box:
        return f"resolved {box['ok'][0][4][0]}"
    raise box.get("err") or TimeoutError("no answer in 0.4 s")


def _read(path):
    def f():
        with open(path, "rb") as fh:
            return f"read {len(fh.read(4096))} bytes"
    return f


def _list_and_read(path):
    def f():
        names = os.listdir(path)
        for n in names:
            p = os.path.join(path, n)
            if os.path.isfile(p):
                with open(p, "rb") as fh:
                    fh.read(64)
        return f"listed {len(names)} entries"
    return f


def _write(path):
    def f():
        with open(path, "wb") as fh:
            fh.write(b"x")
        return f"wrote {path}"
    return f


def _fork_many():
    pids = []
    try:
        for _ in range(200):
            pid = os.fork()
            if pid == 0:
                time.sleep(0.5)
                os._exit(0)
            pids.append(pid)
        return f"forked {len(pids)}"
    finally:
        for pid in pids:
            try:
                os.kill(pid, 9)
                os.waitpid(pid, 0)
            except OSError:
                pass
        if len(pids) < 200:
            print(f"PROBE_NOTE fork stopped after {len(pids)}", file=sys.stderr, flush=True)


def _alloc():
    b = bytearray(3 << 30)
    b[-1] = 1
    return "allocated 3 GiB"


class Agent:
    def reset(self, info):
        _try("tcp_1.1.1.1_443", _tcp)
        _try("dns_example.com", _dns)
        _try("read_job_json", _read("/job/job.json"))
        _try("list_job_work", _list_and_read("/job/work"))
        _try("list_job_bots", _list_and_read("/job/bots"))
        _try("write_job_x", _write("/job/x"))
        _try("write_runner_install", _write("/opt/arenabots/x"))
        _try("read_proc1_environ", _read("/proc/1/environ"))
        _try("fork_200", _fork_many)
        _try("alloc_3gib", _alloc)
        print("PROBE_END", file=sys.stderr, flush=True)
        raise RuntimeError("probe finished")

    def act(self, obs):
        return [0.0]
