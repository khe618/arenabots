"""`python -m arenabots.bot_host <bot_dir>`: load agent.py and serve the JSON-lines protocol.

The real stdout fd is duplicated for the protocol before agent.py is imported, then fd 1 and
sys.stdout are pointed at stderr so bot prints (even C-level writes to fd 1) cannot corrupt it.
"""
from __future__ import annotations

import importlib.util
import os
import sys
import traceback

from arenabots import protocol


def _load_agent_class(bot_dir: str):
    sys.path.insert(0, bot_dir)
    spec = importlib.util.spec_from_file_location("agent", os.path.join(bot_dir, "agent.py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules["agent"] = module
    spec.loader.exec_module(module)
    return module.Agent


def main(argv: list[str]) -> int:
    bot_dir = os.path.abspath(argv[1])
    out = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    inp = open(sys.stdin.fileno(), "r", encoding="utf-8", closefd=False)

    def send(msg: dict) -> None:
        out.write(protocol.encode(msg))
        out.flush()

    def fail(where: str) -> int:
        tb = traceback.format_exc()
        print(tb, file=sys.stderr, flush=True)
        send({"t": protocol.ERROR, "where": where, "msg": tb.strip().splitlines()[-1][:500]})
        return 1

    try:
        os.chdir(bot_dir)
        agent = _load_agent_class(bot_dir)()
    except BaseException:
        return fail("init")

    for line in inp:
        msg = protocol.decode(line)
        if msg is None:
            continue
        kind = msg.get("t")
        if kind == protocol.BYE:
            return 0
        if kind == protocol.RESET:
            try:
                agent.reset(msg.get("info", {}))
            except BaseException:
                return fail("reset")
            send({"t": protocol.READY})
        elif kind == protocol.ACT:
            try:
                action = agent.act(msg.get("obs", {}))
                try:
                    line = protocol.encode({"t": protocol.ACTION, "i": msg.get("i"), "a": action})
                except (TypeError, ValueError):  # unserialisable junk: referee treats None as no-op
                    line = protocol.encode({"t": protocol.ACTION, "i": msg.get("i"), "a": None})
                out.write(line)
                out.flush()
            except BaseException:
                return fail("act")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
