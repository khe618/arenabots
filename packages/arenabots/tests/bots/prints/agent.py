import os


class Agent:
    def __init__(self):
        print("debug init")

    def reset(self, info):
        print("debug reset", info)

    def act(self, obs):
        print("debug act", obs)
        os.write(1, b"c-level write to fd 1\n")
        return [0.25]
