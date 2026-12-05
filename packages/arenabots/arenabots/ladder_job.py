"""Ladder job harness: run the matches described by <job_dir>/job.json, write results.json.

Runs inside the no-network sandbox as root (``--isolate``): every bot is extracted afresh per
match, owned by its own unprivileged user, and removed afterwards. Between matches every process
of the bot users is killed (the job fails if one survives) and their files under /tmp, /dev/shm
and /var/tmp are deleted. House bots (``house:<name>``) are trusted package code and run as root,
in the referee's own user, even under ``--isolate``. Knows nothing about any environment."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import PurePosixPath, PureWindowsPath
from pathlib import Path

from . import botref, registry
from .bot_proc import DEFAULT_LIMITS
from .checks import run_check
from .referee import run_series_match, series_sides

MAX_UNZIPPED_BYTES = 25 * 1024 * 1024
MAX_MEMBERS = 10_000
USERS = ("arena0", "arena1")


def _safe_extract(zip_path: Path, dest: Path) -> None:
    """Extract with path-traversal protection; raises ValueError / BadZipFile on a bad archive."""
    with zipfile.ZipFile(zip_path) as zf:
        infos = zf.infolist()
        if len(infos) > MAX_MEMBERS:
            raise ValueError("zip has too many members")
        if sum(i.file_size for i in infos) > MAX_UNZIPPED_BYTES:
            raise ValueError("zip expands to more than the size limit")
        for i in infos:
            name = i.filename
            if (name.startswith(("/", "\\")) or PurePosixPath(name).is_absolute()
                    or PureWindowsPath(name).is_absolute() or PureWindowsPath(name).drive
                    or ".." in PurePosixPath(name.replace("\\", "/")).parts):
                raise ValueError(f"unsafe path in zip: {name!r}")
        dest.mkdir(parents=True, exist_ok=True)
        root = dest.resolve()
        copied = 0
        for i in infos:
            target = (dest / i.filename).resolve()
            if target != root and root not in target.parents:
                raise ValueError(f"unsafe path in zip: {i.filename!r}")
            if i.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(i) as src, open(target, "wb") as out:
                    while chunk := src.read(1 << 16):
                        copied += len(chunk)
                        if copied > MAX_UNZIPPED_BYTES:
                            raise ValueError("zip expands to more than the size limit")
                        out.write(chunk)


def _prepare(job_dir: Path, ref: str, env, side: int, isolate: bool) -> tuple[Path, str | None]:
    """Return (bot directory, user to run it as). Zips get a fresh extraction for ``side``; a
    zip that cannot be extracted leaves an empty directory, which forfeits like any broken bot."""
    if ref.startswith("house:"):
        return botref.resolve(ref, env), None  # trusted package files, no sandbox user needed
    work = job_dir / "work" / f"arena{side}"
    bot = work / "bot"
    shutil.rmtree(work, ignore_errors=True)
    try:
        _safe_extract(job_dir / ref, bot)
    except (ValueError, zipfile.BadZipFile, OSError):
        shutil.rmtree(bot, ignore_errors=True)
        bot.mkdir(parents=True, exist_ok=True)
    user = None
    if isolate:
        user = f"arena{side}"
        import pwd
        pw = pwd.getpwnam(user)
        for d in (job_dir / "work", work):  # ancestors must be traversable by the bot user
            os.chmod(d, 0o711)
        for root, dirs, files in os.walk(bot):
            for n in dirs + files:
                os.lchown(os.path.join(root, n), pw.pw_uid, pw.pw_gid)
        os.chown(bot, pw.pw_uid, pw.pw_gid)
        os.chmod(bot, 0o700)
    return bot, user


def _user_uids(users) -> set[int]:
    import pwd
    uids = set()
    for u in users:
        try:
            uids.add(pwd.getpwnam(u).pw_uid)
        except KeyError:
            pass
    return uids


def _owned_pids(uids, proc: str = "/proc") -> list[int]:
    """Live processes whose real uid is in ``uids``. Zombies are skipped: they hold no resources
    and disappear once their (root) parent reaps them."""
    pids = []
    for d in os.listdir(proc):
        if not d.isdigit():
            continue
        uid = state = None
        try:
            with open(os.path.join(proc, d, "status")) as f:
                for line in f:
                    if line.startswith("State:"):
                        state = line.split()[1]
                    elif line.startswith("Uid:"):
                        uid = int(line.split()[1])
                    if uid is not None and state is not None:
                        break
        except (OSError, ValueError, IndexError):
            continue
        if uid in uids and state != "Z":
            pids.append(int(d))
    return pids


def _kill_users(users=USERS, timeout_s: float = 5.0) -> None:
    """SIGKILL every process owned by the sandbox users (setsid children escape killpg) and wait.
    Raises if any survive the timeout: the job fails rather than run the next match beside them."""
    import signal
    uids = _user_uids(users)
    if not uids:
        return
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if not _owned_pids(uids):
            return
        for u in users:
            try:
                subprocess.run(["pkill", "-KILL", "-u", u], check=False, capture_output=True)
            except OSError:
                pass
        for pid in _owned_pids(uids):
            try:
                os.kill(pid, getattr(signal, "SIGKILL", 9))
            except OSError:
                pass
        time.sleep(0.05)
    left = _owned_pids(uids)
    if left:
        raise RuntimeError(f"sandbox user processes still running after {timeout_s} s: {left[:10]}")


SHARED_TMP_DIRS = ("/tmp", "/dev/shm", "/var/tmp")


def _owner(path: str) -> int:
    return os.lstat(path).st_uid


def _remove_user_files(uids, roots=SHARED_TMP_DIRS) -> None:
    """Delete every file, link and directory owned by ``uids`` under the shared writable dirs,
    so nothing a bot left there reaches the next match. Never follows symlinks."""
    for root in roots:
        if not os.path.isdir(root):
            continue
        for dirpath, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
            keep = []
            for n in dirnames:
                full = os.path.join(dirpath, n)
                try:
                    mine = _owner(full) in uids
                except OSError:
                    continue
                if mine:
                    if os.path.islink(full):
                        _unlink(full)
                    else:
                        shutil.rmtree(full, ignore_errors=True)
                else:
                    keep.append(n)
            dirnames[:] = keep
            for n in filenames:
                full = os.path.join(dirpath, n)
                try:
                    if _owner(full) in uids:
                        _unlink(full)
                except OSError:
                    pass


def _unlink(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def _cleanup(job_dir: Path, isolate: bool = False) -> None:
    if isolate:
        _kill_users()
        _remove_user_files(_user_uids(USERS))
    shutil.rmtree(job_dir / "work", ignore_errors=True)


def _lock_down(job_dir: Path) -> None:
    """Bot users must only reach their own work dir: root-only bots/ and replays/, job_dir x-only."""
    os.chmod(job_dir, 0o711)
    for name in ("bots", "replays", "logs"):
        d = job_dir / name
        if name == "replays":
            d.mkdir(exist_ok=True)
        if d.exists():
            os.chown(d, 0, 0)
            os.chmod(d, 0o700)


def _run_check_item(job_dir, env, item, isolate) -> dict:
    try:
        bot, user = _prepare(job_dir, item["bot"], env, 0, isolate)
        rep = run_check(env, bot, run_as=(user, None),
                        limits=DEFAULT_LIMITS if isolate else None)
    finally:
        _cleanup(job_dir, isolate)
    problems = rep["problems"]
    return {"id": item["id"], "kind": "check", "status": "done", "ok": rep["ok"],
            "problems": problems,
            "report": {k: rep[k] for k in ("bot_time_s", "budget_fraction", "timeouts",
                                           "forfeit", "reason", "log_tail")}}


def _run_series_item(job_dir, env, item, isolate) -> dict:
    refs, names = item["bots"], tuple(item.get("names") or ("A", "B"))
    matches = []
    for k, seed in enumerate(item["seeds"]):
        order = series_sides(k)
        try:
            prepared = [_prepare(job_dir, refs[order[s]], env, s, isolate) for s in (0, 1)]
            replay_rel = f"replays/{item['id']}_{k + 1}.json.gz"
            (job_dir / "replays").mkdir(exist_ok=True)
            by_series = [None, None]
            for s in (0, 1):
                by_series[order[s]] = prepared[s][0]
            o = run_series_match(env, by_series, k, seed, out_dir=None, names=names,
                                 run_as=(prepared[0][1], prepared[1][1]),
                                 limits=DEFAULT_LIMITS if isolate else None,
                                 replay_path=job_dir / replay_rel, include_seed=False)
        finally:
            _cleanup(job_dir, isolate)
        matches.append({"k": k + 1, "winner": o.result.winner, "reason": o.result.reason,
                        "swapped": o.swapped, "stats": o.result.stats,
                        "bot_time_s": list(o.bot_time_s), "timeouts": list(o.timeouts),
                        "forfeits": list(o.forfeits), "replay": replay_rel})
    return {"id": item["id"], "kind": "series", "status": "done", "matches": matches}


def run_job(job_dir: Path, *, isolate: bool) -> dict:
    start = time.monotonic()
    job_dir = Path(job_dir)
    job = json.loads((job_dir / "job.json").read_text(encoding="utf-8"))
    env = registry.get_env(job["env"])
    if str(env.version) != str(job["env_version"]):
        raise RuntimeError(f"env_version mismatch for {job['env']}: job has "
                           f"{job['env_version']!r}, installed is {env.version!r}")
    if isolate:
        _lock_down(job_dir)
    time_box = job.get("time_box_s", 180)
    results: dict[str, dict] = {}
    items = job["items"]
    for item in items:  # checks always run first
        if item["kind"] == "check":
            results[item["id"]] = _run_check_item(job_dir, env, item, isolate)
    ran_series = False
    for item in items:
        if item["kind"] != "series":
            continue
        if ran_series and time.monotonic() - start > time_box:
            results[item["id"]] = {"id": item["id"], "kind": "series", "status": "skipped",
                                   "matches": []}
            continue
        results[item["id"]] = _run_series_item(job_dir, env, item, isolate)
        ran_series = True
    out = {"elapsed_s": round(time.monotonic() - start, 3),
           "items": [results[i["id"]] for i in items]}
    (job_dir / "results.json").write_text(json.dumps(out), encoding="utf-8")
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="arenabots.ladder_job")
    ap.add_argument("job_dir", type=Path)
    ap.add_argument("--isolate", action="store_true",
                    help="run each bot as its own unprivileged user (POSIX, root only)")
    args = ap.parse_args(argv)
    if args.isolate and (os.name == "nt" or os.geteuid() != 0):
        print("--isolate requires POSIX and root", file=sys.stderr)
        return 2
    try:
        run_job(args.job_dir, isolate=args.isolate)
    except Exception as e:
        print(f"ladder job failed: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
