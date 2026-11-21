import numpy as np


class Agent:
    def reset(self, info):
        pass

    def act(self, obs):
        return list(np.array([0.5, -1.0], dtype=np.float32))
