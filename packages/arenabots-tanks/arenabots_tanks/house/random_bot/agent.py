"""House bot "random": wanders with random track/turret commands and fires at random.

The floor of the ladder: it moves (so it is not a sitting duck) but never aims.
Each command is held for a random 0.25-1.5 s so the tank drives somewhere instead
of jittering in place. Seeded from the side, so a given match replays identically.
Standard library only.
"""
import random


class Agent:
    def reset(self, info):
        self.rng = random.Random(7919 + int(info.get("side", 0)))
        self.hold = 0
        self.cmd = [0.0, 0.0, 0.0]

    def act(self, obs):
        rng = self.rng
        if self.hold <= 0:
            self.cmd = [rng.uniform(-1, 1), rng.uniform(-1, 1), rng.uniform(-1, 1)]
            self.hold = rng.randint(5, 30)  # control steps (20 Hz)
        self.hold -= 1
        fire = 1.0 if rng.random() < 0.1 else 0.0
        return [self.cmd[0], self.cmd[1], self.cmd[2], fire]
