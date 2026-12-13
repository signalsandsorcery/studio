# Baseline — sas-gateway

- Date: 2026-06-09  SHA: 0c62172a  Branch: fable-refactor
- Command: `set -a && . ./.env.test && set +a && .venv/bin/python -m pytest tests/ -q`
- Result: **GREEN** — 112 passed, 8 warnings, 1.23s.
- Note: bare `pytest` fails at collection (DATABASE_URL unset) → finding CLI-001. asyncio.coroutine deprecation warnings in test mocks (py3.12 removal risk) — fold into W9 review.
