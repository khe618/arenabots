class Agent:
    def __init__(self):
        with open("weights.txt") as f:
            self.w = float(f.read().strip())

    def reset(self, info):
        pass

    def act(self, obs):
        return [self.w * 2]
