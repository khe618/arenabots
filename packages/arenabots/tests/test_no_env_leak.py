from pathlib import Path

SDK = Path(__file__).resolve().parents[1] / "arenabots"


def test_sdk_has_no_env_names():
    files = [p for p in SDK.rglob("*") if p.is_file() and "__pycache__" not in p.parts]
    assert files
    for p in files:
        text = p.read_text(encoding="utf-8", errors="ignore")
        assert "tank" not in text.lower(), p
        assert "tank" not in p.name.lower(), p
