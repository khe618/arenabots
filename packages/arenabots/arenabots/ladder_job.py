"""Ladder job harness: run the matches described by <job_dir>/job.json, write results.json.

Runs inside the no-network sandbox as root (``--isolate``): every bot is extracted afresh per
match, owned by its own unprivileged user, and removed afterwards. Each side's bot runs in its own
cgroup v2 (one CPU, 2 GiB, 32 tasks) when /sys/fs/cgroup allows it, with single-threaded math
libraries. Between matches every process of the bot users is killed (if one survives, nothing
more runs: see run_job) and their files under /tmp, /dev/shm and /var/tmp are deleted. House bots
(``house:<name>``) are trusted package code and run as root, in the referee's own user, even
under ``--isolate``. Knows nothing about any environment."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import traceback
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


class EnvVersionMismatch(RuntimeError):
    """The job was planned for an env version this install does not have (a stale snapshot)."""


class SandboxUnsafe(RuntimeError):
    """Bot processes could not be cleared: nothing else may run in this sandbox."""


EXIT_CRASHED = 1
EXIT_USAGE = 2
EXIT_ENV_MISMATCH = 3
EXIT_UNSAFE = 4  # results.json was written; the items after the failure are `skipped`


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
        raise SandboxUnsafe(f"sandbox user processes still running after {timeout_s} s: {left[:10]}")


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


CGROUP_ROOT = Path("/sys/fs/cgroup")
CGROUP_CONTROLLERS = ("cpu", "memory", "pids")
# Per bot: one CPU (quota = period), 2 GiB of memory, 32 tasks.
CGROUP_LIMITS = {"cpu.max": "100000 100000", "memory.max": str(2 << 30), "pids.max": "32"}


def _enable_controllers(cg: Path) -> None:
    have = set((cg / "cgroup.subtree_control").read_text().split())
    missing = [c for c in CGROUP_CONTROLLERS if c not in have]
    if missing:
        (cg / "cgroup.subtree_control").write_text(" ".join("+" + c for c in missing))


def _setup_cgroups(root: Path = CGROUP_ROOT) -> tuple[Path, Path] | None:
    """Best effort: one cgroup v2 per side under <root>/arenabots, each capped at one CPU, 2 GiB
    and 32 tasks. None (and the job runs on rlimits alone) when <root> is not a writable cgroup2
    mount with the cpu, memory and pids controllers, or any step fails."""
    try:
        if not (root / "cgroup.controllers").is_file() or not os.access(root, os.W_OK):
            return None
        if not set(CGROUP_CONTROLLERS) <= set((root / "cgroup.controllers").read_text().split()):
            return None
        _enable_controllers(root)
        base = root / "arenabots"
        base.mkdir(exist_ok=True)
        _enable_controllers(base)
        out = []
        for user in USERS:
            cg = base / user
            cg.mkdir(exist_ok=True)
            for name, value in CGROUP_LIMITS.items():
                (cg / name).write_text(value)
            out.append(cg)
        return out[0], out[1]
    except OSError:
        return None


def _kill_cgroups(cgroups) -> None:
    """SIGKILL everything in the bots' cgroups (cgroup.kill when the kernel has it)."""
    import signal
    for cg in cgroups or ():
        try:
            if (cg / "cgroup.kill").exists():
                (cg / "cgroup.kill").write_text("1")
                continue
        except OSError:
            pass
        try:
            pids = [int(x) for x in (cg / "cgroup.procs").read_text().split()]
        except (OSError, ValueError):
            continue
        for pid in pids:
            try:
                os.kill(pid, getattr(signal, "SIGKILL", 9))
            except OSError:
                pass


def _cleanup(job_dir: Path, isolate: bool = False, cgroups=None) -> None:
    if isolate:
        _kill_cgroups(cgroups)
        _kill_users()
        _remove_user_files(_user_uids(USERS))
    shutil.rmtree(job_dir / "work", ignore_errors=True)


def _run_check_item(job_dir, env, item, isolate, cgroups=None) -> dict:
    try:
        bot, user = _prepare(job_dir, item["bot"], env, 0, isolate)
        rep = run_check(env, bot, run_as=(user, None),
                        limits=DEFAULT_LIMITS if isolate else None,
                        cgroups=cgroups or (None, None))
    finally:
        _cleanup(job_dir, isolate, cgroups)
    problems = rep["problems"]
    return {"id": item["id"], "kind": "check", "status": "done", "ok": rep["ok"],
            "problems": problems,
            "report": {k: rep[k] for k in ("bot_time_s", "budget_fraction", "timeouts",
                                           "forfeit", "reason", "log_tail")}}


def _run_series_item(job_dir, env, item, isolate, cgroups=None) -> dict:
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
                                 replay_path=job_dir / replay_rel, include_seed=False,
                                 cgroups=cgroups or (None, None))
        finally:
            _cleanup(job_dir, isolate, cgroups)
        matches.append({"k": k + 1, "winner": o.result.winner, "reason": o.result.reason,
                        "swapped": o.swapped, "stats": o.result.stats,
                        "bot_time_s": list(o.bot_time_s), "timeouts": list(o.timeouts),
                        "forfeits": list(o.forfeits), "replay": replay_rel})
    return {"id": item["id"], "kind": "series", "status": "done", "matches": matches}


def _short_error(e: BaseException, item: dict) -> str:
    """One line for results.json: exception type and the start of its message, seeds masked."""
    msg = (str(e).splitlines() or [""])[0]
    for seed in item.get("seeds") or ():
        msg = msg.replace(str(seed), "<seed>")
    return f"{type(e).__name__}: {msg}"[:200].rstrip(": ")


def _error_item(item: dict, e: BaseException) -> dict:
    out = {"id": item["id"], "kind": item["kind"], "status": "error", "error": _short_error(e, item)}
    if item["kind"] == "series":
        out["matches"] = []
    return out


def _skipped_item(item: dict) -> dict:
    out = {"id": item["id"], "kind": item["kind"], "status": "skipped"}
    if item["kind"] == "series":
        out["matches"] = []
    return out


def run_job(job_dir: Path, *, isolate: bool, cgroup_root: Path = CGROUP_ROOT) -> dict:
    """Runs the job and writes results.json (contract below). One item failing does not stop the
    others: it is reported as an `error` item and the job goes on. Only a sandbox that can no
    longer be cleaned (bot processes that survive SIGKILL) stops it: results.json is still
    written, every item not yet started is `skipped`, and SandboxUnsafe is raised. A job planned
    for another env version, or for an env this install does not have, raises EnvVersionMismatch
    before anything runs (no results.json).

    results.json: {"elapsed_s": float, "cgroups": bool, "items": [...]} in job order, where
      check  = {"id", "kind": "check", "status": "done", "ok", "problems", "report"}
      series = {"id", "kind": "series", "status": "done", "matches": [...]}
               match = {"k", "winner", "reason", "swapped", "stats", "bot_time_s", "timeouts",
                        "forfeits", "replay"}
      either kind may instead be {"id", "kind", "status": "skipped"} (time box, after an
      unsafe failure, or a series with a bot whose check failed or errored; series also carry "matches": []) or {"id", "kind", "status": "error",
      "error": short message} (series also carry "matches": []; partial matches are dropped).
    "cgroups" says whether the bots ran in per-bot cgroups (isolate mode, writable cgroup2)."""
    start = time.monotonic()
    job_dir = Path(job_dir)
    job = json.loads((job_dir / "job.json").read_text(encoding="utf-8"))
    try:
        env = registry.get_env(job["env"])
    except KeyError:
        raise EnvVersionMismatch(f"environment {job['env']!r} is not installed "
                                 f"(available: {registry.available()})") from None
    if str(env.version) != str(job["env_version"]):
        raise EnvVersionMismatch(f"env_version mismatch for {job['env']}: job has "
                                 f"{job['env_version']!r}, installed is {env.version!r}")
    cgroups = None
    if isolate:
        _lock_down(job_dir)
        cgroups = _setup_cgroups(cgroup_root)
    time_box = job.get("time_box_s", 180)
    results: dict[str, dict] = {}
    items = job["items"]
    unsafe: SandboxUnsafe | None = None

    def guarded(item, fn) -> dict:
        nonlocal unsafe
        try:
            out = fn(job_dir, env, item, isolate, cgroups)
        except SandboxUnsafe as e:
            unsafe = e
            return _error_item(item, e)
        except Exception as e:
            print(f"item {item['id']} failed:", file=sys.stderr)
            traceback.print_exc()
            out = _error_item(item, e)
            try:
                _cleanup(job_dir, isolate, cgroups)
            except SandboxUnsafe as e2:
                unsafe = e2
        return out

    # checks always run first
    for item in items:
        if item["kind"] != "check":
            continue
        results[item["id"]] = _skipped_item(item) if unsafe else guarded(item, _run_check_item)
    # A bot whose check failed or errored: the site discards its series unrated, so don't play them.
    unchecked = {item["bot"] for item in items if item["kind"] == "check"
                 and not (results[item["id"]]["status"] == "done" and results[item["id"]]["ok"])}
    ran_series = False
    for item in items:
        if item["kind"] != "series":
            continue
        if unsafe or unchecked.intersection(item["bots"]) \
                or (ran_series and time.monotonic() - start > time_box):
            results[item["id"]] = _skipped_item(item)
            continue
        results[item["id"]] = guarded(item, _run_series_item)
        ran_series = True
    out = {"elapsed_s": round(time.monotonic() - start, 3), "cgroups": cgroups is not None,
           "items": [results[i["id"]] for i in items]}
    (job_dir / "results.json").write_text(json.dumps(out), encoding="utf-8")
    if unsafe is not None:
        raise unsafe
    return out


def main(argv: list[str] | None = None) -> int:
    """Exit codes: 0 done; 1 crashed (no results.json); 2 usage; 3 env version mismatch (the
    runner snapshot is stale; no results.json); 4 sandbox unsafe (results.json written)."""
    ap = argparse.ArgumentParser(prog="arenabots.ladder_job")
    ap.add_argument("job_dir", type=Path)
    ap.add_argument("--isolate", action="store_true",
                    help="run each bot as its own unprivileged user (POSIX, root only)")
    args = ap.parse_args(argv)
    if args.isolate and (os.name == "nt" or os.geteuid() != 0):
        print("--isolate requires POSIX and root", file=sys.stderr)
        return EXIT_USAGE
    try:
        run_job(args.job_dir, isolate=args.isolate)
    except EnvVersionMismatch as e:
        print(f"ladder job refused: {e}", file=sys.stderr)
        return EXIT_ENV_MISMATCH
    except SandboxUnsafe as e:
        print(f"ladder job stopped, sandbox unsafe: {e}", file=sys.stderr)
        return EXIT_UNSAFE
    except Exception as e:
        print(f"ladder job failed: {type(e).__name__}: {e}", file=sys.stderr)
        return EXIT_CRASHED
    return 0


if __name__ == "__main__":
    sys.exit(main())
