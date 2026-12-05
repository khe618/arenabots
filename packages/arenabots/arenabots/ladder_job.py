"""Ladder job harness: run the matches described by <job_dir>/job.json, write results.json.

Runs inside the no-network sandbox as root (``--isolate``): every bot is extracted afresh per
match, owned by its own unprivileged user, and removed afterwards. Knows nothing about any
environment."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
import zipfile
from pathlib import PurePosixPath, PureWindowsPath
from pathlib import Path

from . import botref, registry
from .bot_proc import DEFAULT_LIMITS
from .checks import run_check
from .referee import run_series_match, series_sides

MAX_UNZIPPED_BYTES = 100 * 1024 * 1024


def _safe_extract(zip_path: Path, dest: Path) -> None:
    """Extract with path-traversal protection; raises ValueError / BadZipFile on a bad archive."""
    with zipfile.ZipFile(zip_path) as zf:
        infos = zf.infolist()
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
        for i in infos:
            target = (dest / i.filename).resolve()
            if target != root and root not in target.parents:
                raise ValueError(f"unsafe path in zip: {i.filename!r}")
            if i.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(i) as src, open(target, "wb") as out:
                    shutil.copyfileobj(src, out)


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


def _cleanup(job_dir: Path) -> None:
    shutil.rmtree(job_dir / "work", ignore_errors=True)


def _run_check_item(job_dir, env, item, isolate) -> dict:
    try:
        bot, user = _prepare(job_dir, item["bot"], env, 0, isolate)
        rep = run_check(env, bot, run_as=(user, None),
                        limits=DEFAULT_LIMITS if isolate else None)
    finally:
        _cleanup(job_dir)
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
                                 replay_path=job_dir / replay_rel)
        finally:
            _cleanup(job_dir)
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
