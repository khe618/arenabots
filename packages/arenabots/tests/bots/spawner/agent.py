import subprocess
import sys


class Agent:
    """Starts a long-lived child that inherits the host's stdout/stderr."""

    def reset(self, info):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(8)"])
        print(f"child pid {child.pid}", flush=True)

    def act(self, obs):
        return [0.25]
