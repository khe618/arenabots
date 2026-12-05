import json
import os
import sys
import zipfile
from pathlib import Path

import pytest

from arenabots import registry
from arenabots.ladder_job import main, run_job
from dummy_env import DummyEnv

BOTS = Path(__file__).parent / "bots"


class HouseEnv(DummyEnv):
    name = "dummy_house"
    house_bots = {"random": BOTS / "good"}


@pytest.fixture(autouse=True)
def _env():
    registry.register(HouseEnv())
    yield
    registry._registered.pop("dummy_house", None)


def zip_bot(job, name, src=None, files=None):
    (job / "bots").mkdir(exist_ok=True)
    out = job / "bots" / f"{name}.zip"
    with zipfile.ZipFile(out, "w") as z:
        if files is not None:
            for n, c in files.items():
                z.writestr(n, c)
        else:
            z.write(BOTS / src / "agent.py", "agent.py")
    return f"bots/{name}.zip"


def write_job(job, items, **kw):
    spec = {"env": "dummy_house", "env_version": "0", "time_box_s": 180, "items": items, **kw}
    (job / "job.json").write_text(json.dumps(spec))


def test_series_results_and_replays(tmp_path):
    a, b = zip_bot(tmp_path, "a", "good"), zip_bot(tmp_path, "b", "good")
    write_job(tmp_path, [{"id": "s1", "kind": "series", "bots": [a, b], "names": ["A", "B"],
                          "seeds": [987654, 876543]}])
    run_job(tmp_path, isolate=False)
    text = (tmp_path / "results.json").read_text()
    res = json.loads(text)
    ms = res["items"][0]["matches"]
    assert [m["k"] for m in ms] == [1, 2]
    assert [m["swapped"] for m in ms] == [False, True]
    for m in ms:
        assert (tmp_path / m["replay"]).is_file()
        assert m["replay"] == f"replays/s1_{m['k']}.json.gz"
    assert "seed" not in text and "987654" not in text
    import gzip
    from arenabots.replay import read_replay
    for m in ms:
        path = tmp_path / m["replay"]
        assert "seed" not in read_replay(path)["meta"]
        raw = gzip.open(path, "rb").read().decode()
        assert "987654" not in raw and "876543" not in raw
    assert not (tmp_path / "work").exists()


def test_check_item(tmp_path):
    bad, good = zip_bot(tmp_path, "bad", "crash_act"), zip_bot(tmp_path, "good", "good")
    write_job(tmp_path, [{"id": "c1", "kind": "check", "bot": bad},
                         {"id": "c2", "kind": "check", "bot": good}])
    res = run_job(tmp_path, isolate=False)
    assert res["items"][0]["ok"] is False and res["items"][0]["problems"]
    assert res["items"][1]["ok"] is True
    assert json.loads((tmp_path / "results.json").read_text())["items"][1]["report"]["forfeit"] is False


def test_time_box_skips_later_series(tmp_path):
    a = zip_bot(tmp_path, "a", "good")
    items = [{"id": f"s{i}", "kind": "series", "bots": [a, a], "names": ["A", "B"], "seeds": [1]}
             for i in range(3)]
    write_job(tmp_path, items, time_box_s=0)
    res = run_job(tmp_path, isolate=False)
    assert [i["status"] for i in res["items"]] == ["done", "skipped", "skipped"]


def test_house_ref_resolves(tmp_path):
    a = zip_bot(tmp_path, "a", "good")
    write_job(tmp_path, [{"id": "s", "kind": "series", "bots": [a, "house:random"],
                          "names": ["A", "house:random"], "seeds": [1, 2]}])
    res = run_job(tmp_path, isolate=False)
    ms = res["items"][0]["matches"]
    assert len(ms) == 2 and not any(any(m["forfeits"]) for m in ms)


def test_bad_zip_is_a_forfeit_not_a_crash(tmp_path):
    good = zip_bot(tmp_path, "good", "good")
    bad = zip_bot(tmp_path, "bad", files={"readme.txt": "hi"})
    evil = zip_bot(tmp_path, "evil", files={"../escape.txt": "x"})
    write_job(tmp_path, [{"id": "s", "kind": "series", "bots": [bad, good], "names": ["A", "B"],
                          "seeds": [1, 2, 3]},
                         {"id": "e", "kind": "series", "bots": [good, evil], "names": ["A", "B"],
                          "seeds": [1]}])
    assert main([str(tmp_path)]) == 0
    res = json.loads((tmp_path / "results.json").read_text())
    for m in res["items"][0]["matches"]:
        assert m["forfeits"] == [True, False] and m["winner"] == 1
    assert res["items"][1]["matches"][0]["forfeits"] == [False, True]
    assert not (tmp_path.parent / "escape.txt").exists()


def test_env_version_mismatch_fails(tmp_path, capsys):
    write_job(tmp_path, [], env_version="999")
    assert main([str(tmp_path)]) != 0
    assert "env_version" in capsys.readouterr().err
    assert not (tmp_path / "results.json").exists()


def test_zip_member_cap(tmp_path):
    from arenabots import ladder_job
    z = zip_bot(tmp_path, "many", files={f"f{i}": "" for i in range(ladder_job.MAX_MEMBERS + 1)})
    with pytest.raises(ValueError):
        ladder_job._safe_extract(tmp_path / z, tmp_path / "out")


def _has_arena_users():
    try:
        import pwd
        pwd.getpwnam("arena0"), pwd.getpwnam("arena1")
        return True
    except Exception:
        return False


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0 or not _has_arena_users(),
                    reason="--isolate needs POSIX root and arena0/arena1 users")
def test_isolate_ownership_and_mode():
    import pwd
    import shutil
    import subprocess
    import tempfile
    from arenabots import ladder_job
    job = Path(tempfile.mkdtemp(dir="/tmp"))
    os.chmod(job, 0o755)
    try:
        ref = zip_bot(job, "a", "good")
        ladder_job._lock_down(job)
        env = HouseEnv()
        bot1, _ = ladder_job._prepare(job, ref, env, 1, True)
        bot0, user = ladder_job._prepare(job, ref, env, 0, True)
        st = bot0.stat()
        assert user == "arena0" and st.st_uid == pwd.getpwnam("arena0").pw_uid
        assert (st.st_mode & 0o777) == 0o700
        assert (bot0 / "agent.py").stat().st_uid == st.st_uid
        assert (job.stat().st_mode & 0o777) == 0o711

        def readable(p):
            code = f"import os;os.listdir({str(p)!r})"
            r = subprocess.run([sys.executable, "-c", code], user="arena0", capture_output=True)
            return r.returncode == 0
        assert not readable(job / "bots") and not readable(job / "replays")
        assert not readable(bot1) and readable(bot0)
    finally:
        shutil.rmtree(job, ignore_errors=True)


# --- isolation hardening (cross-platform: /proc, uids and ownership are faked) ---

def _fake_proc(root, procs):
    """procs: {pid: (uid, state letter)} -> a /proc-like tree with status files."""
    root.mkdir()
    (root / "self").mkdir()
    for pid, (uid, state) in procs.items():
        d = root / str(pid)
        d.mkdir()
        (d / "status").write_text(
            f"Name:\tx\nState:\t{state} (whatever)\nTgid:\t{pid}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n")
    return root


def test_owned_pids_skips_zombies_and_other_users(tmp_path):
    from arenabots import ladder_job
    proc = _fake_proc(tmp_path / "proc", {10: (1001, "S"), 11: (1001, "Z"), 12: (0, "R"),
                                          13: (1002, "R")})
    assert sorted(ladder_job._owned_pids({1001, 1002}, proc=str(proc))) == [10, 13]


def test_kill_users_raises_when_processes_survive(monkeypatch):
    from arenabots import ladder_job
    monkeypatch.setattr(ladder_job, "_user_uids", lambda users: {1001})
    monkeypatch.setattr(ladder_job, "_owned_pids", lambda uids, proc="/proc": [424242])
    monkeypatch.setattr(ladder_job.subprocess, "run", lambda *a, **k: None)
    monkeypatch.setattr(ladder_job.os, "kill", lambda pid, sig: None)
    with pytest.raises(RuntimeError, match="still running"):
        ladder_job._kill_users(timeout_s=0.2)


def test_kill_users_returns_once_only_zombies_remain(monkeypatch):
    from arenabots import ladder_job
    calls = []
    monkeypatch.setattr(ladder_job, "_user_uids", lambda users: {1001})
    monkeypatch.setattr(ladder_job, "_owned_pids", lambda uids, proc="/proc": calls.append(1) or [])
    ladder_job._kill_users(timeout_s=0.2)
    assert calls


def test_remove_user_files(tmp_path, monkeypatch):
    from arenabots import ladder_job
    root = tmp_path / "tmp"
    (root / "keep").mkdir(parents=True)
    (root / "keep" / "bad_nested.txt").write_text("x")
    (root / "keep" / "ok.txt").write_text("x")
    (root / "bad_dir" / "sub").mkdir(parents=True)
    (root / "bad_dir" / "sub" / "f").write_text("x")
    (root / "bad_file").write_text("x")
    monkeypatch.setattr(ladder_job, "_owner",
                        lambda p: 1001 if os.path.basename(p).startswith("bad") else 0)
    ladder_job._remove_user_files({1001}, roots=(str(root), str(tmp_path / "missing")))
    left = sorted(str(p.relative_to(root)).replace("\\", "/") for p in root.rglob("*"))
    assert left == ["keep", "keep/ok.txt"]


def test_cleanup_isolated_kills_then_removes_user_files(tmp_path, monkeypatch):
    from arenabots import ladder_job
    seen = []
    monkeypatch.setattr(ladder_job, "_kill_users", lambda users=ladder_job.USERS: seen.append("kill"))
    monkeypatch.setattr(ladder_job, "_user_uids", lambda users: {1001})
    monkeypatch.setattr(ladder_job, "_remove_user_files",
                        lambda uids, roots=ladder_job.SHARED_TMP_DIRS: seen.append(("rm", uids, roots)))
    (tmp_path / "work").mkdir()
    ladder_job._cleanup(tmp_path, isolate=True)
    assert seen == ["kill", ("rm", {1001}, ("/tmp", "/dev/shm", "/var/tmp"))]
    assert not (tmp_path / "work").exists()


def test_cleanup_not_isolated_touches_no_shared_dirs(tmp_path, monkeypatch):
    from arenabots import ladder_job
    monkeypatch.setattr(ladder_job, "_remove_user_files", lambda *a, **k: pytest.fail("called"))
    monkeypatch.setattr(ladder_job, "_kill_users", lambda *a, **k: pytest.fail("called"))
    ladder_job._cleanup(tmp_path, isolate=False)


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0 or not _has_arena_users(),
                    reason="--isolate needs POSIX root and arena0/arena1 users")
def test_isolate_cleanup_removes_arena_tmp_files_and_processes():
    import pwd
    import subprocess
    import tempfile
    from arenabots import ladder_job
    pw = pwd.getpwnam("arena0")
    planted = Path(tempfile.mkdtemp(dir="/tmp"))
    os.chown(planted, pw.pw_uid, pw.pw_gid)
    (planted / "f").write_text("x")
    os.chown(planted / "f", pw.pw_uid, pw.pw_gid)
    proc = subprocess.Popen(["sleep", "60"], user="arena0", start_new_session=True)
    job = Path(tempfile.mkdtemp(dir="/tmp"))
    try:
        ladder_job._cleanup(job, isolate=True)
        assert proc.wait(timeout=5) is not None
        assert not planted.exists()
        assert not ladder_job._owned_pids({pw.pw_uid})
    finally:
        proc.kill()
        import shutil
        shutil.rmtree(job, ignore_errors=True)
        shutil.rmtree(planted, ignore_errors=True)
