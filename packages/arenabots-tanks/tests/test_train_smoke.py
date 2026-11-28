"""train_ppo end to end at toy size: trains, exports policy.npz, and the ppo template
bot loaded with it passes `arenabots check`."""
import json
import shutil
import subprocess
import sys

import numpy as np
import pytest

pytest.importorskip("stable_baselines3")
pytest.importorskip("torch")


def _run(*args, timeout=300):
    return subprocess.run([sys.executable, *args], capture_output=True, text=True, timeout=timeout)


@pytest.mark.slow
def test_smoke_train_then_check(tmp_path):
    out = tmp_path / "run"
    p = _run("-m", "arenabots_tanks.train_ppo", "--steps", "2048", "--envs", "2",
             "--out", str(out), "--eval-episodes", "0")
    assert p.returncode == 0, p.stdout + p.stderr
    npz = out / "policy.npz"
    assert npz.is_file()
    with np.load(npz) as z:
        assert z["w0"].shape == (64, 35) and z["w2"].shape == (4, 64)

    bot = tmp_path / "bot"
    p = _run("-m", "arenabots.cli", "new", str(bot), "--env", "tanks", "--template", "ppo", "--json")
    assert p.returncode == 0, p.stdout + p.stderr
    shutil.copy(npz, bot / "policy.npz")
    p = _run("-m", "arenabots.cli", "check", str(bot), "--env", "tanks", "--json")
    payload = json.loads(p.stdout)
    assert p.returncode == 0 and payload["ok"], payload


def test_export_npz_matches_sb3_deterministic_action(tmp_path):
    """The numpy forward pass of the exported weights equals SB3's deterministic action."""
    import torch
    from stable_baselines3 import PPO

    from arenabots_tanks.gym_env import TanksGymEnv
    from arenabots_tanks.train_ppo import POLICY_KWARGS, NumpyPolicy, export_npz

    env = TanksGymEnv(seed=0)
    model = PPO("MlpPolicy", env, policy_kwargs=POLICY_KWARGS, device="cpu", n_steps=64, seed=0)
    path = tmp_path / "policy.npz"
    export_npz(model, path)
    pol = NumpyPolicy(path)
    obs, _ = env.reset(seed=0)
    for _ in range(10):
        want, _ = model.predict(obs, deterministic=True)
        with torch.no_grad():
            raw = model.policy.action_net(model.policy.mlp_extractor.forward_actor(
                torch.as_tensor(obs[None]))).numpy()[0]
        np.testing.assert_allclose(pol.raw(obs), raw, rtol=1e-5, atol=1e-5)
        np.testing.assert_allclose(np.clip(pol.raw(obs), -1, 1), want, rtol=1e-5, atol=1e-5)
        obs, *_ = env.step(want)


def test_export_folds_obs_scale_into_first_layer(tmp_path):
    """Trained on obs * OBS_SCALE, exported with the scale: policy.npz takes raw obs."""
    import torch
    from stable_baselines3 import PPO

    from arenabots_tanks.gym_env import TanksGymEnv
    from arenabots_tanks.train_ppo import OBS_SCALE, POLICY_KWARGS, NumpyPolicy, ScaleObs, export_npz

    assert OBS_SCALE.shape == (35,)
    raw_env = TanksGymEnv(seed=1)
    model = PPO("MlpPolicy", ScaleObs(TanksGymEnv(seed=1)), policy_kwargs=POLICY_KWARGS,
                device="cpu", n_steps=64, seed=1)
    path = tmp_path / "policy.npz"
    export_npz(model, path, OBS_SCALE)
    pol = NumpyPolicy(path)
    obs, _ = raw_env.reset(seed=1)
    for _ in range(10):
        with torch.no_grad():
            want = model.policy.action_net(model.policy.mlp_extractor.forward_actor(
                torch.as_tensor((obs * OBS_SCALE)[None]))).numpy()[0]
        np.testing.assert_allclose(pol.raw(obs), want, rtol=1e-4, atol=1e-5)
        obs, *_ = raw_env.step(raw_env.action_space.sample())
