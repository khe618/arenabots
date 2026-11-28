"""YOUR BOT: a neural-network policy trained with PPO. See README.md for how to train one.

How it works
- `policy.npz` (next to this file) holds the weights of a small MLP: 35 inputs -> 64 tanh
  -> 64 tanh -> 4 outputs. `python -m arenabots_tanks.train_ppo` writes it.
- Each step the observation dict is flattened into 35 numbers (`flatten_obs`, below), run
  through the network with numpy, and the 4 outputs become the action
  `[left_wheel, right_wheel, turret_turn, fire]`, clipped to [-1, 1]; it fires when the
  4th output is above 0.
- Imports: only the standard library, numpy and onnxruntime (or files next to this one), so
  the flattening is copied here rather than imported from arenabots_tanks. Keep it in sync
  with `arenabots_tanks.gym_env.flatten_obs`, or the network sees scrambled inputs.
- Time budget: about 1 ms per step; this forward pass takes tens of microseconds.
"""
import os

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
POLICY = os.path.join(HERE, "policy.npz")

# --- copied from arenabots_tanks.gym_env.flatten_obs (keep in sync) --------------------
OBS_SIZE = 35
_SLICES = (("self", 10), ("enemy", 5), ("lidar", 16), ("events", 4))


def flatten_obs(obs):
    """The observation dict as a (35,) float32 array: self, enemy, lidar, events."""
    out = np.empty(OBS_SIZE, dtype=np.float32)
    i = 0
    for key, n in _SLICES:
        out[i:i + n] = obs[key]
        i += n
    return out


class Agent:
    def __init__(self):
        if not os.path.isfile(POLICY):
            raise FileNotFoundError(
                f"{POLICY} is missing: train one with `python -m arenabots_tanks.train_ppo "
                f"--steps 2000000 --out runs/ppo` and copy runs/ppo/policy.npz here (see README.md)")
        with np.load(POLICY) as z:
            n = sum(1 for k in z.files if k.startswith("w"))
            # (W, b) per layer, float32; W is (out, in)
            self.layers = [(z[f"w{i}"].astype(np.float32), z[f"b{i}"].astype(np.float32))
                           for i in range(n)]

    def reset(self, info):
        pass

    def act(self, obs):
        x = flatten_obs(obs)
        last = len(self.layers) - 1
        for i, (w, b) in enumerate(self.layers):
            x = w @ x + b
            if i < last:
                x = np.tanh(x)
        a = np.clip(x, -1.0, 1.0)
        return [float(a[0]), float(a[1]), float(a[2]), 1.0 if x[3] > 0 else 0.0]
