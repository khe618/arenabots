"""Train a Tanks bot with PPO (stable-baselines3) and export it for the ppo template.

    python -m arenabots_tanks.train_ppo --steps 2000000 --out runs/ppo [--opponents random,heuristic] [--envs 8]

Needs the training extra: pip install -e "packages/arenabots-tanks[train]" (CPU torch is
enough; training always runs on the CPU).

- Policy: an MLP with two tanh layers of 64 for both the actor and the critic (SB3
  "MlpPolicy"); the environment is `TanksGymEnv` in `--envs` worker processes
  (SubprocVecEnv). Each episode picks a random side and an opponent from `--opponents`.
- Every `--eval-every` steps the current policy is exported to DIR/policy.npz and, unless
  `--eval-episodes 0`, played deterministically against each opponent; the win / draw /
  loss record is printed and appended to DIR/log.jsonl.
- DIR/policy.npz holds the actor's mean network only (w0, b0, w1, b1, w2, b2; W is
  (out, in)): exactly what `templates/ppo/agent.py` evaluates with numpy. Copy it into
  your bot directory.
"""
from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import gymnasium as gym
import numpy as np
import torch
from stable_baselines3 import PPO
from stable_baselines3.common.callbacks import BaseCallback
from stable_baselines3.common.vec_env import DummyVecEnv, SubprocVecEnv

from .gym_env import TanksGymEnv, flatten_obs

POLICY_KWARGS = dict(net_arch=dict(pi=[64, 64], vf=[64, 64]), activation_fn=torch.nn.Tanh)
# Fixed per-slot input scale (self[10], enemy[5], lidar[16], events[4]) so every input is
# roughly in [-1, 1]. The network trains on obs * OBS_SCALE; export_npz folds the scale
# into the first layer, so policy.npz takes the raw flatten_obs() vector.
OBS_SCALE = np.array([1 / 1.5, 1 / 1.5, 1 / 6, 1, 1, 1 / math.pi, 1 / 7, 1, 1, 1]
                     + [1, 1 / 6, 1 / 6, 1 / 3, 1 / 3]
                     + [1 / 6] * 16
                     + [1, 1, 1, 1], dtype=np.float32)
EVAL_SEED_BASE = 1_000_000  # evaluation matches use their own seeds, apart from the ladder's


class ScaleObs(gym.ObservationWrapper):
    def __init__(self, env, scale=OBS_SCALE):
        super().__init__(env)
        self.scale = scale

    def observation(self, obs):
        return (obs * self.scale).astype(np.float32)


def export_npz(model: PPO, path: str | Path, obs_scale: np.ndarray | None = None) -> None:
    """Save the actor's mean network (Linear/Tanh layers + action_net) as numpy arrays.
    With obs_scale (the model was trained on obs * obs_scale) the scale is folded into
    the first layer's weights, so the file takes raw flatten_obs() vectors."""
    linears = [m for m in model.policy.mlp_extractor.policy_net if isinstance(m, torch.nn.Linear)]
    linears.append(model.policy.action_net)
    arrays = {}
    for i, lin in enumerate(linears):
        arrays[f"w{i}"] = lin.weight.detach().cpu().numpy().astype(np.float32)
        arrays[f"b{i}"] = lin.bias.detach().cpu().numpy().astype(np.float32)
    if obs_scale is not None:
        arrays["w0"] = (arrays["w0"] * np.asarray(obs_scale, dtype=np.float32)[None, :]).astype(np.float32)
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.stem + ".tmp.npz")
    np.savez(tmp, **arrays)
    tmp.replace(path)


class NumpyPolicy:
    """The exported network evaluated exactly as the ppo template bot does."""

    def __init__(self, path: str | Path):
        with np.load(path) as z:
            n = sum(1 for k in z.files if k.startswith("w"))
            self.layers = [(z[f"w{i}"], z[f"b{i}"]) for i in range(n)]

    def raw(self, x: np.ndarray) -> np.ndarray:
        x = np.asarray(x, dtype=np.float32)
        for i, (w, b) in enumerate(self.layers):
            x = w @ x + b
            if i < len(self.layers) - 1:
                x = np.tanh(x)
        return x

    def act(self, obs: dict) -> list[float]:
        x = self.raw(flatten_obs(obs))
        a = np.clip(x, -1.0, 1.0)
        return [float(a[0]), float(a[1]), float(a[2]), 1.0 if x[3] > 0 else 0.0]


def evaluate(policy: NumpyPolicy, opponent: str, episodes: int, seed0: int = EVAL_SEED_BASE) -> dict:
    """W/D/L of `policy` vs `opponent` over `episodes` matches, sides alternating."""
    env = TanksGymEnv(opponent=opponent)
    w = d = l = 0
    for i in range(episodes):
        env._fixed_side = i % 2
        obs, _ = env.reset(seed=seed0 + i)
        x = obs
        while True:
            a = policy.raw(x)
            act = np.clip(a, -1.0, 1.0)
            act[3] = 1.0 if a[3] > 0 else 0.0
            x, _, term, trunc, info = env.step(act)
            if term or trunc:
                break
        t = info["terminal_reward"]
        w, d, l = w + (t > 0), d + (t == 0), l + (t < 0)
    return {"wins": w, "draws": d, "losses": l, "win_rate": w / episodes if episodes else None}


class _EvalCallback(BaseCallback):
    def __init__(self, out: Path, every: int, opponents: list[str], episodes: int, t0: float):
        super().__init__()
        self.out, self.every, self.opponents, self.episodes, self.t0 = out, every, opponents, episodes, t0
        self.next_at = every

    def _on_training_start(self) -> None:
        self.next_at = self.model.num_timesteps + self.every  # also right after --resume

    def _on_step(self) -> bool:
        if self.num_timesteps >= self.next_at:
            self.next_at += self.every
            run_eval(self.model, self.out, self.opponents, self.episodes, self.t0)
        return True


def run_eval(model: PPO, out: Path, opponents: list[str], episodes: int, t0: float) -> dict:
    export_npz(model, out / "policy.npz", OBS_SCALE)
    row = {"steps": int(model.num_timesteps), "wall_s": round(time.time() - t0, 1)}
    if episodes > 0:
        pol = NumpyPolicy(out / "policy.npz")
        for name in opponents:
            row[name] = evaluate(pol, f"house:{name}", episodes)
    with open(out / "log.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps(row) + "\n")
    rec = "  ".join(f"vs {n}: {row[n]['wins']}W {row[n]['draws']}D {row[n]['losses']}L"
                    for n in opponents if n in row)
    sps = row["steps"] / max(row["wall_s"], 1e-9)
    print(f"[{row['wall_s']:7.0f}s] {row['steps']:>9} steps ({sps:.0f}/s)  {rec}", flush=True)
    return row


def _make_env(opponents: list[str], seed: int, aim_bonus: float = 0.0, approach_bonus: float = 0.0,
              blind_fire_cost: float = 0.0):
    def f():
        return ScaleObs(TanksGymEnv(opponent=[f"house:{o}" for o in opponents], seed=seed,
                                    aim_bonus=aim_bonus, approach_bonus=approach_bonus,
                                    blind_fire_cost=blind_fire_cost))
    return f


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m arenabots_tanks.train_ppo", description=__doc__.split("\n")[0])
    p.add_argument("--steps", type=int, required=True, help="total environment steps")
    p.add_argument("--out", type=Path, required=True, help="output dir (policy.npz, log.jsonl, model.zip)")
    p.add_argument("--opponents", default="random", help="comma-separated house bots, sampled per episode")
    p.add_argument("--envs", type=int, default=8, help="parallel worker processes")
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--eval-every", type=int, default=250_000, help="steps between evaluations")
    p.add_argument("--eval-episodes", type=int, default=20, help="matches per opponent per evaluation")
    p.add_argument("--eval-opponents", default="random,heuristic")
    p.add_argument("--n-steps", type=int, default=1024, help="rollout length per env per update")
    p.add_argument("--batch-size", type=int, default=2048)
    p.add_argument("--epochs", type=int, default=10)
    p.add_argument("--lr", type=float, default=3e-4)
    p.add_argument("--gamma", type=float, default=0.99)
    p.add_argument("--ent-coef", type=float, default=0.0)
    p.add_argument("--aim-bonus", type=float, default=0.0,
                   help="training-only shaping per step with the enemy in sight (see gym_env)")
    p.add_argument("--approach-bonus", type=float, default=0.0,
                   help="training-only shaping per metre closed on the enemy (see gym_env)")
    p.add_argument("--blind-fire-cost", type=float, default=0.0,
                   help="training-only cost per step of firing with the enemy out of sight (see gym_env)")
    p.add_argument("--log-std-init", type=float, default=0.0, help="initial log std of the action noise")
    p.add_argument("--resume", type=Path, default=None, help="continue from a saved model.zip")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    torch.set_num_threads(1)  # small MLP: threads only add overhead next to the workers
    opponents = [o.strip() for o in args.opponents.split(",") if o.strip()]
    eval_opps = [o.strip() for o in args.eval_opponents.split(",") if o.strip()]
    out: Path = args.out
    out.mkdir(parents=True, exist_ok=True)
    n_steps = max(64, min(args.n_steps, args.steps // args.envs))
    batch = min(args.batch_size, n_steps * args.envs)
    fns = [_make_env(opponents, args.seed * 1000 + i, args.aim_bonus, args.approach_bonus,
                     args.blind_fire_cost) for i in range(args.envs)]
    venv = SubprocVecEnv(fns) if args.envs > 1 else DummyVecEnv(fns)
    t0 = time.time()
    try:
        if args.resume:
            model = PPO.load(args.resume, env=venv, device="cpu",
                             custom_objects={"learning_rate": args.lr, "ent_coef": args.ent_coef})
        else:
            model = PPO("MlpPolicy", venv, policy_kwargs={**POLICY_KWARGS, "log_std_init": args.log_std_init}, device="cpu", seed=args.seed,
                        n_steps=n_steps, batch_size=batch, n_epochs=args.epochs, learning_rate=args.lr,
                        gamma=args.gamma, gae_lambda=0.95, ent_coef=args.ent_coef, verbose=0)
        cb = _EvalCallback(out, args.eval_every, eval_opps, args.eval_episodes, t0)
        model.learn(total_timesteps=args.steps, callback=cb, reset_num_timesteps=not args.resume)
        model.save(out / "model.zip")
        run_eval(model, out, eval_opps, args.eval_episodes, t0)
    finally:
        venv.close()
    print(f"wrote {out / 'policy.npz'} after {model.num_timesteps} steps in {time.time() - t0:.0f}s", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
