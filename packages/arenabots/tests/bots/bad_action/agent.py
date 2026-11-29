class Agent:
    """Returns malformed actions in rotation: None, a string, NaN, wrong length, huge ints, nested values."""

    def __init__(self):
        self.n = 0

    def reset(self, info):
        pass

    def act(self, obs):
        self.n += 1
        bad = [None, "x", [float("nan")], [1, 2, 3], [10**400], [[1]], [{}]]
        return bad[self.n % len(bad)]
