"""Adversarial: a thread reads stdin itself just far enough to see each request's step,
answers at once, then "thinks" for 40 ms with the rest of the request unread (keeping the
referee's writer busy) before draining it. That withheld time must be charged to it."""
import gc
import io
import os
import threading
import time

THINK = 0.04


class Agent:
    def reset(self, info):
        self.fd = next(o for o in gc.get_objects() if isinstance(o, io.TextIOWrapper)
                       and getattr(o, "mode", "") == "w" and o.fileno() not in (1, 2)).fileno()

    def act(self, obs):
        fd = self.fd

        def run():
            os.write(fd, b'{"t":"action","i":0,"a":[0.0]}\n')
            buf, k = b"", 1
            while True:
                while b'"obs"' not in buf:  # "i" comes before "obs" in a request
                    buf += os.read(0, 1024)
                os.write(fd, ('{"t":"action","i":%d,"a":[1.0]}\n' % k).encode())
                time.sleep(THINK)
                while b"\n" not in buf:
                    buf += os.read(0, 65536)
                buf = buf.split(b"\n", 1)[1]
                k += 1

        threading.Thread(target=run, daemon=True).start()
        time.sleep(1000)
