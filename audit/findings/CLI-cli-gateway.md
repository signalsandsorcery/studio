# Findings — sas-cli, sas-gateway, push-bridge, Errantry framework

## W9 (completed S7 2026-06-09) — agent IDs renumbered to avoid collision with CLI-001/002

### Gateway security cluster (fix batch candidate B-009)

### CLI-020 Admin auth: plaintext password header, no rate limit, no failed-attempt logging
- Severity: P1   Category: security   Tier: B (B-009)   Status: open
- Files: sas-gateway/app/routes/admin.py:24-39
- Proposed fix: rate-limit (5/min), bcrypt hash comparison (ADMIN_PASSWORD_HASH), WARN-log failures with IP. (Transport is TLS via Fly, so "sniffer" risk is overstated — the real issues are brute-force + no audit trail.)

### CLI-021 Loose pins on auth/LLM-critical Python deps
- Severity: P2   Category: security   Tier: B (B-009)   Status: open
- Files: sas-gateway/requirements.txt:10-15 (google-genai>=1.0.0, google-auth>=2.0.0, svix>=1.40.0)
- Proposed fix: lock to prod-verified exacts (or add a pip-compile lock file).

### CLI-022 asyncio.coroutine in test mocks — removed in Python 3.13
- Severity: P2   Category: test-gap   Tier: B (B-009)   Status: open
- Files: sas-gateway/tests/test_endpoints.py, test_structured_output.py (the 8 DeprecationWarnings in the baseline run)
- Proposed fix: `async def` mock replacements; unblocks future py upgrade.

### CLI-023 Gemini token estimation = chars/4 heuristic
- Severity: P2   Category: bug   Tier: C   Status: open
- Files: sas-gateway/app/routes/gemini_proxy.py:160-166 — budget tracking drifts from real usage; prefer response usage metadata (count_tokens as fallback).

### CLI-024 Admin stats zero-user edge + atomic-increment fragility note
- Severity: P3   Category: smell   Tier: B   Status: open
- Files: admin.py:144-188; token_usage_service.py:178-199 (atomicity is CORRECT today + regression-tested; extract/document so nobody "optimizes" it into a read-modify-write).

### CLI-025 JWT validation: correct today (RS256 pinned, audience+issuer enforced)
- Severity: informational (positive)   Status: verified by W9 — keep the explicit algorithms list.

### Embedded CLI (canonical)

### CLI-010 events stream has no reconnect
- Severity: P2   Category: bug   Tier: B   Status: open
- Files: sas-app/cli/api-client.ts:127-161 (push-bridge has the backoff pattern to copy).

### CLI-011 list-actions JSON mode loses hidden-tool count (stderr-only hint)
- Severity: P3   Category: api-usability   Tier: B   Status: open — `{ actions, hiddenCount }` object in JSON mode. NOTE: shape change = check Errantry CLI suite + manifest cache consumers first.

### CLI-012 Port-from-sas-cli list (feeds the embedded-CLI ergonomics work, Errantry-measured)
- Status: backlog — (1) command grouping in help, (2) human remediation/nextSteps rendering for --pretty (sas-cli/src/output.ts:52-70), (3) documented exit-code map (3=connection, 4=timeout, 2=tool failure), (4) flagAliases handling, (5) unknown-flag→key=value compat note. Then archive ../sas-cli (Phase 4).

### Push-bridge + Errantry framework minors

- CLI-030 push-bridge: fire-and-forget executes swallow failures (WARN-log + pad flash); no port fallback (P3s).
- ERR-010 electron-bridge db_query read-only guard is pattern-based (document + add INSERT-rejection test) (P2).
- ERR-011 Errantry core pins LLM SDKs with carets — baselines want exact pins (P2).
- ERR-012 mock provider lacks failure-path entries (P3).

### CLI-001 Gateway tests fail at collection unless .env.test is manually exported
- Severity: P1   Category: bug (test infra)
- Tier: A/B (new root conftest.py shim — new test-infra file)   Status: needs-decision
- Files: sas-gateway/app/db.py:9 (raises if DATABASE_URL unset at import), sas-gateway/app/config.py:60 (pydantic env_file=".env" only — never .env.test, and doesn't export to os.environ), sas-gateway/README.md:58-61 (documents `cp .env.test.example .env.test && pytest -v`, which cannot work)
- Evidence: baseline 2026-06-09 — `pytest tests/ -q` → RuntimeError DATABASE_URL not set (collection error). With `set -a && . ./.env.test && set +a` → 112 passed in 1.2s.
- Proposed fix: add `sas-gateway/conftest.py` (new file, no deps): parse `.env.test` and `os.environ.setdefault()` each var before app imports. Makes the README command work on a fresh clone. Zero production-code changes.
- Decision: approved (blanket 2026-06-09). Shim falls back to `.env.test.example` so a fresh clone needs zero setup.
- Fixed-in: 1700bf32 (Status: **fixed** — 112 passed on both load paths)

### CLI-002 sas-gateway/test.db is a generated artifact but tracked — INVALID
- Severity: —   Category: smell (repo)
- Tier: —   Status: wontfix (recon claim was stale: `git ls-files` shows test.db was never tracked; it exists on disk and is already gitignored)
- Files: sas-gateway/test.db
- Decision: closed S3 2026-06-09 after direct verification.
- Fixed-in: n/a
