"""Make bare `pytest` work out of the box (audit CLI-001).

app/config.py loads only `.env` (pydantic env_file) and app/db.py reads
os.environ at import time, so the test suite needs the .env.test variables
exported before any app module imports. This root conftest loads them —
preferring `.env.test` (your local copy) and falling back to
`.env.test.example` (committed fixtures) so a fresh clone runs tests with no
setup step. Existing exported env vars are never overridden.
"""
import os
from pathlib import Path

_HERE = Path(__file__).parent

for _candidate in (".env.test", ".env.test.example"):
    _env = _HERE / _candidate
    if _env.exists():
        for _line in _env.read_text().splitlines():
            _line = _line.strip()
            if _line and not _line.startswith("#") and "=" in _line:
                _key, _value = _line.split("=", 1)
                os.environ.setdefault(_key.strip(), _value.strip())
        break
