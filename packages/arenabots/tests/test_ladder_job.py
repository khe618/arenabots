import json
import os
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
                          "seeds": [111, 222]}])
    run_job(tmp_path, isolate=False)
    text = (tmp_path / "results.json").read_text()
    res = json.loads(text)
    ms = res["items"][0]["matches"]
    assert [m["k"] for m in ms] == [1, 2]
    assert [m["swapped"] for m in ms] == [False, True]
    for m in ms:
        assert (tmp_path / m["replay"]).is_file()
        assert m["replay"] == f"replays/s1_{m['k']}.json.gz"
    assert "seed" not in text and "111" not in text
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


@pytest.mark.skipif(os.name == "nt" or os.geteuid() != 0, reason="--isolate needs POSIX root")
def test_isolate_ownership_and_mode():
    import pwd
    import shutil
    import tempfile
    from arenabots import ladder_job
    job = Path(tempfile.mkdtemp(dir="/tmp"))
    os.chmod(job, 0o755)
    try:
        ref = zip_bot(job, "a", "good")
        env = HouseEnv()
        bot, user = ladder_job._prepare(job, ref, env, 1, True)
        st = bot.stat()
        assert user == "arena1" and st.st_uid == pwd.getpwnam("arena1").pw_uid
        assert (st.st_mode & 0o777) == 0o700
        assert (bot / "agent.py").stat().st_uid == st.st_uid
    finally:
        shutil.rmtree(job, ignore_errors=True)
