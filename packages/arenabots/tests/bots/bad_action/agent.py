class Agent:
    """Returns malformed actions in rotation: None, a string, NaN, wrong length."""

    def __init__(self):
        self.n = 0

    def reset(self, info):
        pass

    def act(self, obs):
        self.n += 1
        return [None, "x", [float("nan")], [1, 2, 3]][self.n % 4]
