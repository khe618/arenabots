# PPO bot template

`agent.py` runs a small neural network (35 -> 64 -> 64 -> 4, tanh) stored in
`policy.npz` next to it, with numpy only. This template ships without weights: train
them first, then copy them in. Without `policy.npz` the bot refuses to start.

## 1. Install the training extra (once)

```
pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install -e "packages/arenabots-tanks[train]"
```

Training runs on the CPU; a GPU does not help a network this small.

## 2. Train

```
python -m arenabots_tanks.train_ppo --steps 6000000 --out runs/ppo --envs 4 --opponents random --approach-bonus 0.05 --aim-bonus 0.001 --ent-coef 0.005
python -m arenabots_tanks.train_ppo --resume runs/ppo/model.zip --steps 2000000 --out runs/ppo --envs 4 --opponents random --approach-bonus 0.05 --aim-bonus 0.001 --blind-fire-cost 0.002 --ent-coef 0 --lr 1e-4
```

- `--steps`: environment steps (one step = 1/20 s of match time). See `docs/balance.md`
  for how many steps the reference run used, how long it took and how well it played.
- `--opponents random,heuristic`: house bots to train against, one picked per episode.
- `--envs`: worker processes. Each holds ~1 GB of memory; use fewer on a small machine.
- `--approach-bonus`, `--aim-bonus`, `--blind-fire-cost`: training-only reward shaping (see
  `gym_env.py`). Without them a fresh policy learns to sit still and fire constantly.
- The two-stage recipe above (~55 min on a 20-core laptop) is the reference run: it beats
  `house:random` 16-0 with 4 draws over 20 seeds but does not beat `house:heuristic`.
- Every `--eval-every` steps it writes `runs/ppo/policy.npz` and prints the current
  record against the house bots, so you can stop early (Ctrl-C) and keep the last one.
- `--resume runs/ppo/model.zip` continues a finished run.

The environment it trains in is `arenabots_tanks.gym_env.TanksGymEnv`: one tank is
yours, the other is a house bot run in-process. Reward: (damage dealt - damage taken) /
100 per step, and +1 / -1 / 0 for a win / loss / draw at the end.

## 3. Copy the weights in and check

```
cp runs/ppo/policy.npz <your bot dir>/
arenabots check <your bot dir> --env tanks
arenabots eval <your bot dir> --env tanks --seeds 20
```

## Changing it

- The observation is flattened by `flatten_obs` in `agent.py`, a copy of
  `arenabots_tanks.gym_env.flatten_obs` (bots cannot import the environment package). If
  you change one, change both, or the network sees different inputs than it trained on.
- A bigger network: edit `POLICY_KWARGS` in `train_ppo.py`; `agent.py` reads any number
  of layers from `policy.npz` (keys `w0, b0, w1, b1, ...`, each W shaped (out, in)).
- Keep `act` fast: the budget is about 1 ms per step on average.
