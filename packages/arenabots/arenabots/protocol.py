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


def encode(msg: dict) -> str:
    """Serialise one message as a single line (with trailing newline)."""
    return json.dumps(msg, separators=(",", ":")) + "\n"


def decode(line: str) -> dict | None:
    """Parse one line; None if it is not a JSON object."""
    try:
        msg = json.loads(line)
    except ValueError:
        return None
    return msg if isinstance(msg, dict) else None
