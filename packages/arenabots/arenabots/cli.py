"""The `arenabots` command line. Non-interactive; `--json` prints exactly one JSON object on stdout.

Exit codes: 0 success, 1 failure (bad input, failed check, ...), 2 usage error (argparse).
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path

from . import registry
from .botref import resolve
from .checks import static_check
from .referee import run_match, run_series
from .replay import read_replay

BUDGET_WARN_FRACTION = 0.8


class CliError(Exception):
    pass


def _emit(args, payload: dict, human: str) -> None:
    if args.json:
        sys.stdout.write(json.dumps(payload) + "\n")
    else:
        sys.stdout.write(human.rstrip("\n") + "\n")


def _env(name: str):
    try:
        return registry.get_env(name)
    except KeyError as e:
        raise CliError(str(e.args[0])) from None


def _bot(ref: str, env) -> Path:
    try:
        return resolve(ref, env)
    except ValueError as e:
        raise CliError(str(e)) from None


def _seeds(args, env) -> list[int]:
    if args.seed is not None:
        return [args.seed]
    n = args.seeds if args.seeds is not None else env.config.series_len
    if n < 1:
        raise CliError("--seeds must be at least 1")
    return list(range(args.seed_start, args.seed_start + n))


def _health(o) -> list | None:
    """Final health in series order (first bot first), when the environment reports it."""
    h = (o.result.stats or {}).get("health")
    if isinstance(h, (list, tuple)) and len(h) == 2:
        return list(h)[::-1] if o.swapped else list(h)
    return None


def _tally(outcomes) -> dict:
    w = sum(1 for o in outcomes if o.result.winner == 0)
    lo = sum(1 for o in outcomes if o.result.winner == 1)
    return {"wins": w, "draws": len(outcomes) - w - lo, "losses": lo}


# ---------------------------------------------------------------- commands

def cmd_envs(args) -> int:
    envs = []
    for name in registry.available():
        e = registry.get_env(name)
        envs.append({
            "name": name, "version": e.version,
            "house_bots": sorted(e.house_bots),
            "templates": [t for t, p in e.templates.items() if Path(p).is_dir()],
            "guide": str(e.guide) if e.guide else None,
        })
    human = "\n".join(
        f"{e['name']} v{e['version']}  house bots: {', '.join(e['house_bots'])}  "
        f"templates: {', '.join(e['templates']) or 'none'}" for e in envs) or "no environments installed"
    _emit(args, {"ok": True, "envs": envs}, human)
    return 0


def cmd_new(args) -> int:
    env = _env(args.env)
    existing = [t for t, p in env.templates.items() if Path(p).is_dir()]
    name = args.template
    if name is None:
        if not existing:
            raise CliError(f"environment {env.name!r} has no templates installed")
        name = existing[0]
    elif name not in env.templates:
        raise CliError(f"unknown template {name!r} for {env.name}; available: {', '.join(existing) or 'none'}")
    src = Path(env.templates[name])
    if not src.is_dir():
        raise CliError(f"template {name!r} is listed but not installed (missing {src}); "
                       f"available: {', '.join(existing) or 'none'}")
    dest = Path(args.dir)
    if dest.exists() and (not dest.is_dir() or any(dest.iterdir())):
        raise CliError(f"{dest} exists and is not an empty directory")
    shutil.copytree(src, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
    _emit(args, {"ok": True, "dir": str(dest), "template": name, "env": env.name},
          f"created {dest} from template {name!r}; next: arenabots check {dest} --env {env.name}")
    return 0


def _match_row(k: int, o, names) -> dict:
    r = o.result
    return {
        "match": k + 1, "seed": o.seed, "winner": r.winner,
        "winner_name": names[r.winner] if r.winner is not None else None,
        "reason": r.reason, "health": _health(o), "stats": r.stats,
        "bot_time_s": list(o.bot_time_s), "timeouts": list(o.timeouts),
        "forfeits": list(o.forfeits), "swapped": o.swapped,
        "replay": str(o.replay_path) if o.replay_path else None,
    }


def cmd_run(args) -> int:
    env = _env(args.env)
    dirs = [_bot(args.bot_a, env), _bot(args.bot_b, env)]
    seeds = _seeds(args, env)
    out = Path(args.out) if args.out else Path("runs") / time.strftime("%Y%m%d-%H%M%S")
    out.mkdir(parents=True, exist_ok=True)
    names = (args.bot_a, args.bot_b)
    outcomes = run_series(env, dirs, seeds, out_dir=out, names=names)
    rows = [_match_row(k, o, names) for k, o in enumerate(outcomes)]
    score = _tally(outcomes)
    payload = {"ok": True, "env": env.name, "bots": list(names), "seeds": seeds,
               "matches": rows, "score": score, "out_dir": str(out)}
    lines = [f"{names[0]} vs {names[1]} on {env.name}"]
    for r in rows:
        who = r["winner_name"] or "draw"
        h = f" health {r['health']}" if r["health"] else ""
        lines.append(f"  match {r['match']} seed {r['seed']}: {who} ({r['reason']}){h} "
                     f"bot time {r['bot_time_s'][0]:.2f}s/{r['bot_time_s'][1]:.2f}s "
                     f"timeouts {r['timeouts']} forfeits {r['forfeits']}  replay {r['replay']}")
    lines.append(f"score for {names[0]}: {score['wins']}W {score['draws']}D {score['losses']}L")
    _emit(args, payload, "\n".join(lines))
    return 0


def cmd_eval(args) -> int:
    env = _env(args.env)
    bot = _bot(args.bot, env)
    if args.seeds < 1:
        raise CliError("--seeds must be at least 1")
    seeds = list(range(args.seed_start, args.seed_start + args.seeds))
    houses = list(env.house_bots)
    if args.house:
        unknown = [h for h in args.house if h not in env.house_bots]
        if unknown:
            raise CliError(f"unknown house bot(s) {', '.join(unknown)}; available: {', '.join(houses)}")
        houses = [h for h in houses if h in args.house]
    results = {}
    for name in houses:
        outs = run_series(env, [bot, _bot(f"house:{name}", env)], seeds, out_dir=None,
                          names=(args.bot, f"house:{name}"))
        t = _tally(outs)
        t["matches"] = len(outs)
        t["forfeits"] = sum(1 for o in outs if o.forfeits[0])
        results[name] = t
    human = "\n".join(f"vs house:{n}: {t['wins']}W {t['draws']}D {t['losses']}L" for n, t in results.items())
    _emit(args, {"ok": True, "env": env.name, "bot": args.bot, "seeds": seeds, "results": results}, human)
    return 0


def cmd_check(args) -> int:
    env = _env(args.env)
    bot = _bot(args.bot, env) if args.bot.startswith("house:") else Path(args.bot)
    problems = static_check(bot)
    budget = env.config.match_budget_s
    info = {"bot_time_s": None, "budget_fraction": None, "timeouts": None, "forfeit": None,
            "reason": None, "log_tail": None}
    if not problems:
        opp = "random" if "random" in env.house_bots else next(iter(env.house_bots))
        tmp = Path(tempfile.mkdtemp(prefix="arenabots-check-"))
        try:
            o = run_match(env, (bot, _bot(f"house:{opp}", env)), 0, replay_path=None,
                          log_dir=tmp / "logs", names=("bot", f"house:{opp}"))
            t = o.bot_time_s[0]
            info.update(bot_time_s=t, budget_fraction=t / budget, timeouts=o.timeouts[0],
                        forfeit=o.forfeits[0], reason=o.result.reason)
            if o.forfeits[0]:
                problems.append("bot forfeited the match (crashed, hung, or exceeded the time budget)")
            if o.timeouts[0]:
                problems.append(f"{o.timeouts[0]} step(s) exceeded the "
                                f"{env.config.step_hard_limit_s * 1000:.0f} ms hard limit")
            if t > BUDGET_WARN_FRACTION * budget:
                problems.append(f"bot used {t:.2f}s of its {budget:.2f}s match budget ({t / budget:.0%}); "
                                f"the limit for this check is {BUDGET_WARN_FRACTION:.0%}")
            log = tmp / "logs" / "bot0.log"
            if problems and log.is_file():
                info["log_tail"] = log.read_text(encoding="utf-8", errors="replace").splitlines()[-20:]
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    ok = not problems
    payload = {"ok": ok, "env": env.name, "bot": args.bot, "problems": problems, **info}
    if ok:
        human = (f"PASS: {args.bot} used {info['bot_time_s']:.2f}s "
                 f"({info['budget_fraction']:.0%} of budget), no timeouts or forfeits")
    else:
        human = "FAIL: " + args.bot + "\n" + "\n".join(f"  - {p}" for p in problems)
        if info["log_tail"]:
            human += "\n  bot log (tail):\n" + "\n".join("    " + x for x in info["log_tail"])
    _emit(args, payload, human)
    return 0 if ok else 1


def cmd_view(args) -> int:
    import webbrowser

    from .serve import make_server

    path = Path(args.replay)
    try:
        doc = read_replay(path)
    except ValueError as e:  # wrong format, or not JSON
        raise CliError(f"{path} is not a replay file: {e}") from None
    env_name = (doc.get("meta") or {}).get("env")
    scene = None
    try:
        scene = registry.get_env(env_name).viewer_scene if env_name else None
    except KeyError:
        pass
    has_scene = scene is not None and Path(scene).is_file()
    srv = make_server(doc, scene if has_scene else None, port=args.port)
    try:
        url = f"http://127.0.0.1:{srv.server_address[1]}/"
        note = "" if has_scene else f" (no viewer scene installed for {env_name!r}: result only)"
        _emit(args, {"ok": True, "url": url, "replay": str(path), "env": env_name, "scene": has_scene},
              f"serving {path} at {url}{note}\npress Ctrl-C to stop")
        sys.stdout.flush()
        if not args.no_open:
            webbrowser.open(url)
        try:
            srv.serve_forever()
        except KeyboardInterrupt:
            pass
    finally:
        srv.server_close()
    return 0


QUICKSTART = Path(__file__).resolve().parent / "QUICKSTART.md"


def cmd_guide(args) -> int:
    if args.env is None:
        path, env_name = QUICKSTART, None
    else:
        env = _env(args.env)
        env_name = env.name
        if not env.guide or not Path(env.guide).is_file():
            raise CliError(f"environment {env.name!r} ships no guide")
        path = Path(env.guide)
    text = path.read_text(encoding="utf-8")
    _emit(args, {"ok": True, "env": env_name, "path": str(path), "text": text}, text)
    return 0


# ---------------------------------------------------------------- entry

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="arenabots", description="Arenabots bot competition CLI")
    sub = p.add_subparsers(dest="command", required=True)

    def add(name, fn, help_, env=True):
        sp = sub.add_parser(name, help=help_)
        sp.set_defaults(fn=fn)
        sp.add_argument("--json", action="store_true", help="print one JSON object on stdout")
        if env:
            sp.add_argument("--env", required=True, help="environment name (see `arenabots envs`)")
        return sp

    sp = add("guide", cmd_guide, "print the quickstart, or an environment's guide with --env", env=False)
    sp.add_argument("--env", default=None, help="print this environment's guide instead")
    add("envs", cmd_envs, "list installed environments", env=False)
    sp = add("new", cmd_new, "create a bot directory from a template")
    sp.add_argument("dir")
    sp.add_argument("--template", default=None)
    sp = add("run", cmd_run, "run a series between two bots (path or house:<name>)")
    sp.add_argument("bot_a")
    sp.add_argument("bot_b")
    g = sp.add_mutually_exclusive_group()
    g.add_argument("--seeds", type=int, default=None, help="number of matches (seeds 0..N-1)")
    g.add_argument("--seed", type=int, default=None, help="a single match with this seed")
    sp.add_argument("--seed-start", type=int, default=0, help="first seed of --seeds (default 0)")
    sp.add_argument("--out", default=None, help="output directory (default runs/<timestamp>)")
    sp = add("eval", cmd_eval, "run a series against every house bot")
    sp.add_argument("bot")
    sp.add_argument("--seeds", type=int, default=10)
    sp.add_argument("--seed-start", type=int, default=0, help="first seed (default 0)")
    sp.add_argument("--house", action="append", default=None,
                    help="only this house bot (repeatable; default: all)")
    sp = add("check", cmd_check, "static checks, then one match against a house bot")
    sp.add_argument("bot")
    sp = add("view", cmd_view, "watch a replay in the browser (serves on 127.0.0.1)", env=False)
    sp.add_argument("replay", help="a .json.gz replay file")
    sp.add_argument("--port", type=int, default=0, help="port to serve on (default: a free one)")
    sp.add_argument("--no-open", action="store_true", help="do not open a browser")
    return p


def main(argv: list[str] | None = None) -> None:
    args = build_parser().parse_args(argv)
    try:
        code = args.fn(args)
    except CliError as e:
        _emit(args, {"ok": False, "error": str(e)}, f"error: {e}")
        code = 1
    except OSError as e:
        _emit(args, {"ok": False, "error": f"{type(e).__name__}: {e}"}, f"error: {e}")
        code = 1
    except Exception as e:  # never a bare traceback with empty stdout under --json
        import traceback
        traceback.print_exc(file=sys.stderr)
        _emit(args, {"ok": False, "error": f"internal error: {type(e).__name__}: {e}"},
              f"error: internal error: {type(e).__name__}: {e}")
        code = 1
    sys.stdout.flush()
    sys.exit(code)


if __name__ == "__main__":
    main()
