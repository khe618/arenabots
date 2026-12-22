"""Export environment metadata and viewer files for the website.

Usage: python -m arenabots.export_envs <site_dir>
"""
from __future__ import annotations

import json
import shutil
import sys
from dataclasses import asdict
from pathlib import Path

from . import registry
from .serve import viewer_files


def _title(name: str, guide_md: str | None) -> str:
    if guide_md:
        for line in guide_md.splitlines():
            if line.startswith("# "):
                title = line[2:].strip()
                if title.endswith(" guide"):
                    title = title[: -len(" guide")].rstrip()
                return title or name
    return name


def export(site_dir: Path) -> dict:
    site_dir = Path(site_dir)
    envs = []
    for name in registry.available():
        env = registry.get_env(name)
        guide = Path(env.guide) if env.guide else None
        if guide is not None and not guide.is_file():
            raise FileNotFoundError(f"environment {env.name!r} guide not found: {guide}")
        guide_md = (guide.read_bytes().decode("utf-8").replace("\r\n", "\n")
                    if guide is not None else None)
        envs.append({
            "name": env.name,
            "version": env.version,
            "replay_schema": env.replay_schema,
            "title": _title(env.name, guide_md),
            "house_bots": sorted(env.house_bots),
            "config": asdict(env.config),
            "guide_md": guide_md,
            "viewer": f"/viewer/{env.name}/index.html",
        })
        dest = site_dir / "public" / "viewer" / env.name
        if dest.exists():
            shutil.rmtree(dest)
        for url, src in viewer_files().items():
            if url == "/":
                continue
            out = dest / url.lstrip("/")
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, out)
        if env.viewer_scene is not None and Path(env.viewer_scene).is_file():
            shutil.copyfile(env.viewer_scene, dest / "scene.js")
    doc = {"envs": envs}
    site_dir.mkdir(parents=True, exist_ok=True)
    with open(site_dir / "envs.json", "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(doc, indent=1, sort_keys=True) + "\n")
    return doc


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 1:
        print("usage: python -m arenabots.export_envs <site_dir>", file=sys.stderr)
        return 2
    export(Path(argv[0]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
