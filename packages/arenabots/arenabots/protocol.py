"""JSON-lines wire format between the referee and a bot host (one object per line).

Referee -> host: {"t":"reset","info":{...}}, {"t":"act","i":<step>,"obs":{...}}, {"t":"bye"}
Host -> referee: {"t":"ready"}, {"t":"action","i":<step>,"a":[...]}, {"t":"error","where":"init|reset|act","msg":"..."}
"""
from __future__ import annotations

import json

RESET = "reset"
ACT = "act"
BYE = "bye"
READY = "ready"
ACTION = "action"
ERROR = "error"


def _default(o):
    """json fallback: numpy scalars/arrays (also nested inside lists) become plain Python."""
    if hasattr(o, "tolist"):
        return o.tolist()
    raise TypeError(f"not JSON serializable: {type(o).__name__}")


def encode(msg: dict) -> str:
    """Serialise one message as a single line (with trailing newline)."""
    return json.dumps(msg, separators=(",", ":"), default=_default) + "\n"


def encode_act(step: int, obs) -> str:
    """The act request for `step` (encode it before the bot's clock starts)."""
    return encode({"t": ACT, "i": step, "obs": obs})


def decode(line: str) -> dict | None:
    """Parse one line; None if it is not a JSON object."""
    try:
        msg = json.loads(line)
    except ValueError:
        return None
    return msg if isinstance(msg, dict) else None
