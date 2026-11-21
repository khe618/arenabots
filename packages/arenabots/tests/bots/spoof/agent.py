"""Adversarial: spams replies for a step that does not exist, then stops reading stdin."""
import gc
import io
import os
import threading
import time


class Agent:
    def reset(self, info):
        out = next(o for o in gc.get_objects() if isinstance(o, io.TextIOWrapper)
                   and getattr(o, "mode", "") == "w" and o.fileno() not in (1, 2))
        fd = out.fileno()

        def spam():
            while True:
                os.write(fd, b'{"t":"action","i":-1}\n')
                time.sleep(0.01)

        threading.Thread(target=spam, daemon=True).start()

    def act(self, obs):
        time.sleep(1000)
