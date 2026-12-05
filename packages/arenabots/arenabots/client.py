"""HTTP client for the arenabots site: token storage, API calls, bot zipping, Blob upload.

Standard library only.
"""
from __future__ import annotations

import hashlib
import http.client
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
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(json.dumps({"token": token}))
    try:
        os.chmod(p, 0o600)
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
    try:
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                status, raw = r.status, r.read()
        except urllib.error.HTTPError as e:
            status, raw = e.code, e.read()
        except urllib.error.URLError as e:
            raise ClientError(f"cannot reach {url}: {e.reason}") from None
    except ValueError:  # message may embed the Authorization header, so never include it
        raise ClientError("invalid request (bad URL or token)") from None
    except (OSError, http.client.HTTPException) as e:
        raise ClientError(f"request to {url} failed: {type(e).__name__}") from None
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
    root = str(bot_dir)
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames
                                 if d not in _SKIP_DIRS and not os.path.islink(os.path.join(dirpath, d)))
            for fn in sorted(filenames):
                full = Path(dirpath, fn)
                if full.is_symlink():
                    continue
                info = zipfile.ZipInfo(full.relative_to(root).as_posix(), (1980, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                z.writestr(info, full.read_bytes())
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


def need(d: dict, *keys: str):
    """Required keys of a server response; anything else is an unexpected-response error."""
    try:
        return [d[k] for k in keys] if len(keys) > 1 else d[keys[0]]
    except (KeyError, TypeError):
        raise ClientError("unexpected response from server") from None
