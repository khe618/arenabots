import hashlib
import io
import json
import shutil
import subprocess
import sys
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

GOOD = Path(__file__).parent / "bots" / "good"
TOKEN = "abp_testtoken"


class Fake:
    def __init__(self):
        self.calls = []
        self.uploads = []
        self.absolute_upload = False
        self.finalize_status = 200
        self.mode = None
        self.bots = {"bots": [{"env": "tanks", "name": "mybot", "versions": [
            {"number": 1, "state": "rated", "rating": {"mu": 25.0, "sigma": 8.0, "ordinal": 1.0},
             "games": 3, "wdl": {"wins": 2, "draws": 0, "losses": 1}, "failReason": None,
             "checkReport": None}], "recentMatches": []}], "notice": None}


@pytest.fixture
def fake(tmp_path, monkeypatch):
    f = Fake()

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, obj):
            if f.mode == "empty" and code == 200 and self.command == "POST":
                obj = {}
            body = json.dumps(obj).encode()
            if f.mode == "drop":
                self.wfile.write(b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{")
                self.wfile.flush()
                self.close_connection = True
                return
            if f.mode == "garbage":
                body = b"<html>nope"
                self.send_response(200)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _body(self):
            return self.rfile.read(int(self.headers.get("content-length") or 0))

        def _authed(self):
            return self.headers.get("authorization") == f"Bearer {TOKEN}"

        def do_GET(self):
            f.calls.append(("GET", self.path))
            if not self._authed():
                return self._send(401, {"error": "unauthorized"})
            self._send(200, f.bots)

        def do_POST(self):
            f.calls.append(("POST", self.path))
            raw = self._body()
            if not self._authed():
                return self._send(401, {"error": "unauthorized"})
            if self.path == "/api/submissions":
                req = json.loads(raw)
                f.request = req
                up = "/api/dev/blob-upload?pathname=bots/v1.zip"
                if f.absolute_upload:
                    up = f"http://127.0.0.1:{self.server.server_address[1]}{up}"
                return self._send(200, {"versionId": "v1", "number": 1, "pathname": "bots/v1.zip",
                                        "clientToken": "ct", "uploadUrl": up})
            if self.path == "/api/submissions/v1/finalize":
                if f.finalize_status != 200:
                    return self._send(f.finalize_status, {"error": "blob size mismatch"})
                return self._send(200, {"state": "queued", "notice": "ladder is busy"})
            self._send(404, {"error": "nope"})

        def do_PUT(self):
            f.calls.append(("PUT", self.path))
            data = self._body()
            f.uploads.append((self.path, dict(self.headers.items()), data))
            self._send(200, {"ok": True})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    f.url = f"http://127.0.0.1:{srv.server_address[1]}"
    monkeypatch.setenv("ARENABOTS_URL", f.url)
    monkeypatch.setenv("APPDATA", str(tmp_path / "cfg"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    monkeypatch.setenv("HOME", str(tmp_path))
    f.cfg = tmp_path / "cfg" / "arenabots" / "config.json"
    yield f
    srv.shutdown()
    srv.server_close()


def cli(*args):
    return subprocess.run([sys.executable, "-m", "arenabots.cli", *args], capture_output=True,
                          text=True, timeout=300)


def login(fake):
    assert cli("login", "--token", TOKEN, "--json").returncode == 0


def test_login_saves_token(fake):
    p = cli("login", "--token", TOKEN, "--json")
    assert p.returncode == 0 and json.loads(p.stdout)["ok"] is True
    assert json.loads(fake.cfg.read_text())["token"] == TOKEN
    p = cli("login", "--token", "bad", "--json")
    assert p.returncode == 1 and "invalid token" in json.loads(p.stdout)["error"]


def test_submit_runs_check_first(fake, tmp_path):
    login(fake)
    bad = tmp_path / "bad"
    bad.mkdir()
    (bad / "agent.py").write_text("raise SystemExit\n")
    n = len(fake.calls)
    p = cli("submit", str(bad), "--env", "tanks", "--json")
    assert p.returncode == 1 and json.loads(p.stdout)["ok"] is False
    assert len(fake.calls) == n


@pytest.mark.parametrize("absolute", [False, True])
def test_submit_happy_path(fake, absolute):
    fake.absolute_upload = absolute
    login(fake)
    p = cli("submit", str(GOOD), "--env", "tanks", "--name", "mybot", "--json")
    assert p.returncode == 0, p.stdout + p.stderr
    out = json.loads(p.stdout)
    assert out["ok"] is True and out["version"] == 1 and out["state"] == "queued"
    path, headers, data = fake.uploads[0]
    h = {k.lower(): v for k, v in headers.items()}
    assert h["authorization"] == "Bearer ct" and h["x-vercel-blob-access"] == "private"
    assert h["x-add-random-suffix"] == "0" and h["x-api-version"] == "13"
    assert fake.request["sha256"] == hashlib.sha256(data).hexdigest()
    assert fake.request["size"] == len(data) and fake.request["name"] == "mybot"
    assert "agent.py" in zipfile.ZipFile(io.BytesIO(data)).namelist()


def test_submit_finalize_400_says_resubmit(fake):
    fake.finalize_status = 400
    login(fake)
    p = cli("submit", str(GOOD), "--env", "tanks", "--json")
    assert p.returncode == 1 and "resubmit" in json.loads(p.stdout)["error"]


def test_submit_without_login_exit_1(fake):
    p = cli("submit", str(GOOD), "--env", "tanks", "--json")
    assert p.returncode == 1 and "arenabots login --token" in json.loads(p.stdout)["error"]
    assert fake.calls == []


def test_status_json(fake):
    login(fake)
    p = cli("status", "--env", "tanks", "--json")
    assert p.returncode == 0
    out = json.loads(p.stdout)
    assert out["ok"] is True and out["bots"][0]["name"] == "mybot"
    assert ("GET", "/api/me/bots?env=tanks") in fake.calls
    assert cli("status", "--json").returncode == 0


def test_zip_skips_venv_and_pycache(tmp_path):
    from arenabots.client import zip_bot
    d = tmp_path / "b"
    shutil.copytree(GOOD, d)
    for sub in (".venv/lib", "__pycache__", "node_modules/x", ".git"):
        (d / sub).mkdir(parents=True, exist_ok=True)
        (d / sub / "f.txt").write_text("x")
    names = zipfile.ZipFile(io.BytesIO(zip_bot(d))).namelist()
    assert "agent.py" in names
    assert not any(n.split("/")[0] in (".venv", "__pycache__", "node_modules", ".git") for n in names)


def one_error(p):
    assert p.returncode == 1 and "Traceback" not in p.stderr
    out = json.loads(p.stdout)
    assert out["ok"] is False and out["error"]


@pytest.mark.parametrize("mode", ["garbage", "drop"])
def test_malformed_or_dropped_responses_exit_1(fake, mode):
    login(fake)
    fake.mode = mode
    one_error(cli("status", "--json"))
    one_error(cli("submit", str(GOOD), "--env", "tanks", "--json"))


def test_submit_response_missing_keys(fake):
    login(fake)
    fake.mode = "empty"
    p = cli("submit", str(GOOD), "--env", "tanks", "--json")
    one_error(p)
    assert "unexpected response" in json.loads(p.stdout)["error"]


def test_status_missing_keys_and_null_ordinal(fake):
    login(fake)
    fake.bots["bots"][0]["versions"][0]["rating"]["ordinal"] = None
    p = cli("status", "--json")
    assert p.returncode == 0
    fake.bots = {"bots": [{"env": "tanks"}]}
    one_error(cli("status", "--json"))


def test_bad_url_and_bad_token(fake, monkeypatch):
    monkeypatch.setenv("ARENABOTS_URL", "http://[bad")
    one_error(cli("login", "--token", TOKEN, "--json"))
    monkeypatch.setenv("ARENABOTS_URL", fake.url)
    one_error(cli("login", "--token", "a\nb", "--json"))
