import time


class Agent:
    def reset(self, info):
        pass

    def act(self, obs):
        time.sleep(0.2)
        return [float(obs.get("step", 0))]
