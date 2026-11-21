"""Local replay server for `arenabots view`: the static viewer shell plus /replay and /scene.js.

Serves only a fixed allow-list: the files shipped in the viewer directory, the replay given on
the command line (decompressed JSON) and the environment's scene module. Nothing else on the
filesystem is reachable, and it binds to 127.0.0.1 only.
"""
from __future__ import annotations

import json
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

VIEWER_DIR = Path(__file__).resolve().parent / "viewer"

CONTENT_TYPES = {  # explicit: Windows' registry can map .js to text/plain, which breaks modules
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".txt": "text/plain; charset=utf-8",
}


def viewer_files(viewer_dir: Path = VIEWER_DIR) -> dict[str, Path]:
    """URL path -> file for every servable file in the viewer directory."""
    out = {}
    for p in sorted(viewer_dir.rglob("*")):
        if p.is_file() and p.suffix in CONTENT_TYPES and "__pycache__" not in p.parts:
            out["/" + p.relative_to(viewer_dir).as_posix()] = p
    out["/"] = viewer_dir / "index.html"
    return out


def make_server(replay_doc: dict, scene_path: Path | None, port: int = 0,
                host: str = "127.0.0.1") -> ThreadingHTTPServer:
    replay_bytes = json.dumps(replay_doc, separators=(",", ":")).encode()
    routes: dict[str, tuple[str, Path | bytes]] = {
        k: (CONTENT_TYPES[v.suffix], v) for k, v in viewer_files().items()}
    routes["/replay"] = ("application/json", replay_bytes)
    if scene_path is not None and Path(scene_path).is_file():
        routes["/scene.js"] = (CONTENT_TYPES[".js"], Path(scene_path))

    class Handler(BaseHTTPRequestHandler):
        server_version = "arenabots-view"

        def _send(self, head_only: bool) -> None:
            path = urlsplit(self.path).path
            route = routes.get(path)
            if route is None:
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            ctype, body = route
            data = body if isinstance(body, bytes) else body.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            if not head_only:
                self.wfile.write(data)

        def do_GET(self):  # noqa: N802
            self._send(False)

        def do_HEAD(self):  # noqa: N802
            self._send(True)

        def log_message(self, format, *args):  # keep stdout clean (--json prints one object)
            pass

    srv = ThreadingHTTPServer((host, port), Handler)
    srv.daemon_threads = True
    return srv
