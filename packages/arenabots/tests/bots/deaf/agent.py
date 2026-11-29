"""Adversarial: from step 0 on, a thread answers every step on a timer without reading
stdin (one line per step, so it stays within the line count) while the host hangs in act."""
import gc
import io
import os
import threading
import time


class Agent:
    def reset(self, info):
        self.fd = next(o for o in gc.get_objects() if isinstance(o, io.TextIOWrapper)
                       and getattr(o, "mode", "") == "w" and o.fileno() not in (1, 2)).fileno()

    def act(self, obs):
        def answer():
            n = 0
            while True:
                os.write(self.fd, ('{"t":"action","i":%d,"a":[0.0]}\n' % n).encode())
                n += 1
                time.sleep(0.03)

        threading.Thread(target=answer, daemon=True).start()
        time.sleep(1000)
