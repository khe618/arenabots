"""Static checks on a bot directory, before anything is run."""
from __future__ import annotations

import ast
import shutil
import sys
import tempfile
from pathlib import Path

MAX_BYTES = 20 * 1024 * 1024
ALLOWED_THIRD_PARTY = {"numpy", "onnxruntime"}
_SKIP_DIRS = {"__pycache__", ".git", ".venv", "venv", "node_modules"}


def _files(bot_dir: Path):
    for p in sorted(bot_dir.rglob("*")):
        if p.is_file() and not (set(p.relative_to(bot_dir).parts[:-1]) & _SKIP_DIRS):
            yield p


def _local_names(bot_dir: Path) -> set[str]:
    names = set()
    for p in bot_dir.iterdir():
        if p.is_file() and p.suffix == ".py":
            names.add(p.stem)
        elif p.is_dir() and p.name not in _SKIP_DIRS:
            names.add(p.name)
    return names


def _check_agent(tree: ast.Module) -> list[str]:
    cls = next((n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "Agent"), None)
    if cls is None:
        return ["agent.py does not define a class named Agent"]
    methods = {n.name for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
    return [f"class Agent is missing method {m}()" for m in ("reset", "act") if m not in methods]


def static_check(bot_dir: Path) -> list[str]:
    bot_dir = Path(bot_dir)
    problems: list[str] = []
    if not bot_dir.is_dir():
        return [f"{bot_dir} is not a directory"]
    agent = bot_dir / "agent.py"
    if not agent.is_file():
        problems.append("agent.py is missing")
    total = 0
    for p in bot_dir.rglob("*"):  # every file counts toward the cap, skipped dirs included
        if not p.is_file():
            continue
        try:
            total += p.stat().st_size
        except OSError:
            pass
    if total > MAX_BYTES:
        problems.append(f"bot directory is {total / 1024 / 1024:.1f} MB; the limit is {MAX_BYTES // 1024 // 1024} MB")
    local = _local_names(bot_dir)
    allowed = set(sys.stdlib_module_names) | ALLOWED_THIRD_PARTY | {"__future__"}
    for p in _files(bot_dir):
        if p.suffix != ".py":
            continue
        rel = p.relative_to(bot_dir).as_posix()
        try:
            tree = ast.parse(p.read_text(encoding="utf-8-sig"), filename=rel)
        except (SyntaxError, ValueError, UnicodeDecodeError) as e:
            problems.append(f"{rel}: cannot parse ({type(e).__name__}: {e})")
            continue
        if p == agent:
            problems.extend(_check_agent(tree))
        bad = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                mods = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                if node.level > 0:
                    continue
                mods = [node.module or ""]
            else:
                continue
            for m in mods:
                top = m.split(".")[0]
                if top not in allowed and top not in local:
                    bad.add(top)
        for top in sorted(bad):
            problems.append(f"{rel}: import of {top!r} is not allowed (only the standard library, numpy, onnxruntime, or files in the bot directory)")
    return problems


BUDGET_WARN_FRACTION = 0.8


def run_check(env, bot_dir: Path, *, run_as=(None, None), limits=None, cgroups=(None, None)) -> dict:
    """Static checks, then one match against a house bot. Returns ok, problems and match stats."""
    from .referee import run_match

    bot = Path(bot_dir)
    problems = static_check(bot)
    budget = env.config.match_budget_s
    info = {"bot_time_s": None, "budget_fraction": None, "timeouts": None, "forfeit": None,
            "reason": None, "log_tail": None}
    if not problems:
        opp = "random" if "random" in env.house_bots else next(iter(env.house_bots))
        tmp = Path(tempfile.mkdtemp(prefix="arenabots-check-"))
        try:
            o = run_match(env, (bot, Path(env.house_bots[opp])), 0, replay_path=None,
                          log_dir=tmp / "logs", names=("bot", f"house:{opp}"),
                          run_as=run_as, limits=limits, cgroups=cgroups)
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
    return {"ok": not problems, "problems": problems, **info}
