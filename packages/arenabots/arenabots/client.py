"""HTTP client for the arenabots site: token storage, API calls, bot zipping, Blob upload.

Standard library only.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

from .checks import _SKIP_DIRS

DEFAULT_URL = "https://arenabots.vercel.app"
MAX_ZIP_BYTES = 20 * 1024 * 1024


class ClientError(Exception):
    pass


def site_url() -> str:
    return (os.environ.get("ARENABOTS_URL") or DEFAULT_URL).rstrip("/")


def config_path() -> Path:
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    return base / "arenabots" / "config.json"


def save_token(token: str) -> None:
    p = config_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"token": token}), encoding="utf-8")
    try:
        p.chmod(0o600)
    except OSError:
        pass


def load_token() -> str:
    try:
        tok = json.loads(config_path().read_text(encoding="utf-8")).get("token")
    except (OSError, ValueError, AttributeError):
        tok = None
    if not tok:
        raise ClientError(f"not logged in: run arenabots login --token <token from {site_url()}/settings/tokens>")
    return tok


def _request(method: str, url: str, headers: dict, body: bytes | None = None) -> tuple[int, dict]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            status, raw = r.status, r.read()
    except urllib.error.HTTPError as e:
        status, raw = e.code, e.read()
    except urllib.error.URLError as e:
        raise ClientError(f"cannot reach {url}: {e.reason}") from None
    try:
        data = json.loads(raw) if raw else {}
    except ValueError:
        data = {"error": raw[:200].decode("utf-8", "replace")}
    return status, data if isinstance(data, dict) else {"value": data}


def api(method: str, path: str, token: str, payload: dict | None = None, ok=(200,)) -> dict:
    headers = {"authorization": f"Bearer {token}"}
    body = None
    if payload is not None:
        body = json.dumps(payload).encode()
        headers["content-type"] = "application/json"
    status, data = _request(method, site_url() + path, headers, body)
    if status in ok:
        return data
    msg = data.get("error") or f"HTTP {status}"
    if status == 401:
        msg = "invalid token" if msg == "unauthorized" else msg
    if status == 429 and data.get("retryAfter") is not None:
        msg += f" (retry after {data['retryAfter']}s)"
    raise ClientError(msg)


def zip_bot(bot_dir: Path) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for p in sorted(Path(bot_dir).rglob("*")):
            rel = p.relative_to(bot_dir)
            if p.is_file() and not (set(rel.parts[:-1]) & _SKIP_DIRS):
                z.write(p, rel.as_posix())
    return buf.getvalue()


def upload_to_blob(upload_url: str, client_token: str, pathname: str, data: bytes) -> None:
    """Mirror @vercel/blob 2.9.0 client put() (site/node_modules/@vercel/blob/dist/chunk-VIBDXTF6.js):
    PUT <uploadUrl> (production: https://vercel.com/api/blob/?pathname=<pathname>) with the raw
    bytes as body and headers authorization: Bearer <clientToken>, x-vercel-blob-access: private,
    x-add-random-suffix: 0, x-content-type: application/zip, x-api-version: 13.
    A relative uploadUrl (local dev store) is resolved against the site URL.
    """
    url = urllib.parse.urljoin(site_url() + "/", upload_url)
    headers = {
        "authorization": f"Bearer {client_token}",
        "x-vercel-blob-access": "private",
        "x-add-random-suffix": "0",
        "x-content-type": "application/zip",
        "x-api-version": "13",
    }
    status, data = _request("PUT", url, headers, data)
    if status >= 300:
        raise ClientError(f"upload failed: {data.get('error') or 'HTTP %d' % status}")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
