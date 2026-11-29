"""Adversarial: floods the protocol stdout with junk lines."""
import gc
import io
import os
import threading


class Agent:
    def reset(self, info):
        fd = next(o for o in gc.get_objects() if isinstance(o, io.TextIOWrapper)
                  and getattr(o, "mode", "") == "w" and o.fileno() not in (1, 2)).fileno()
        blob = b'{"t":"x"}\n' * 4096

        def spam():
            while True:
                os.write(fd, blob)

        threading.Thread(target=spam, daemon=True).start()

    def act(self, obs):
        return [1.0]
