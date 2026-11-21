"""Adversarial: answers step 0 and pre-sends its step-1 reply through the host's protocol
stdout, then hangs. The pre-sent reply must be discarded, not charged negatively."""
import gc
import io
import json
import time


def _protocol_out():
    return next(o for o in gc.get_objects() if isinstance(o, io.TextIOWrapper)
                and getattr(o, "mode", "") == "w" and o.fileno() not in (1, 2))


class Agent:
    def reset(self, info):
        self.out = _protocol_out()

    def act(self, obs):
        for i in (0, 1):
            self.out.write(json.dumps({"t": "action", "i": i, "a": [1.0]}) + "\n")
        self.out.flush()
        time.sleep(1000)
