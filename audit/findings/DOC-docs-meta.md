# Findings — docs & repo meta

### DOC-001 Root README stale references
- Severity: P1   Category: docs
- Tier: A   Status: in-progress (P1 fix wave, S1)
- Files: README.md:44 (broken `../sas-audio-tool` link), :45 (stem-splitter described as "Python/PyInstaller" — it is C++ demucs.cpp), :46 (DeclarAgent/ section — dir does not exist; replaced by native MCP server in sas-app), :75 (legacy submodule paragraph), :83 ("OldDAW-sdk/" — not in the tree)
- Proposed fix: correct in place now; full front-door rewrite deferred to Phase 5.
- Decision: pre-authorized (plan approval)
- Fixed-in:

### DOC-002 Makefile dead/stale targets
- Severity: P1   Category: docs
- Tier: A   Status: in-progress (P1 fix wave, S1)
- Files: Makefile:33-34 (test-processor → missing sas-audio-processor), :39-40 (test-stem → venv/pytest that never existed for the C++ rewrite), no test-tool target
- Proposed fix: drop test-processor; test-stem = build smoke; add test-tool (parity gate); update help + `test` aggregate.
- Decision: pre-authorized (plan approval)
- Fixed-in:

### DOC-003 Root CLAUDE.md test table wrong
- Severity: P1   Category: docs
- Tier: A   Status: in-progress (P1 fix wave, S1)
- Files: CLAUDE.md:23 (stem-splitter `source venv/bin/activate && pytest tests/ -v` — fictional), missing sas-gateway + sas-cli rows
- Proposed fix: stem-splitter row → build-smoke gate; add gateway (`.venv` pytest) + sas-cli rows.
- Decision: pre-authorized (plan approval)
- Fixed-in:

### DOC-004 Internal working notes tracked at repo root
- Severity: P1   Category: docs
- Tier: B   Status: needs-decision
- Files: retry-tokens.md, token-usage-implementation-plan.md, docs/deferred-cleanup-runbook.md, docs/plugin-extraction-runbook.md
- Evidence: implementation runbooks / roadmap internals; shouldn't ship in a public release.
- Proposed fix: move to a private notes repo (or local gitignored dir) during Phase 4; decide together.
- Decision: approved (blanket 2026-06-09) — moved to gitignored `notes-private/` (files preserved on disk); ARCHITECTURE.md runbook link replaced; empty docs/ removed.
- Fixed-in: a6c1c214 (Status: **fixed**)

### DOC-005 CONTRIBUTING.md stale and in the wrong place
- Severity: P1   Category: docs
- Tier: A   Status: open (Phase 5)
- Files: sas-app/CONTRIBUTING.md (last touched 2026-02-24; root README links into it)
- Proposed fix: Phase 5 — move to root, rewrite monorepo-wide (test table, plugin-dev path, PR expectations).
- Decision:
- Fixed-in:

### DOC-006 Missing plugin READMEs
- Severity: P1   Category: docs
- Tier: A content, submodule commit needs ask   Status: open (Phase 5)
- Files: ../sas-drum-plugin (no README), ../sas-instrument-plugin (no README)
- Proposed fix: Phase 5 — write minimal READMEs (purpose, SDK version, build, test).
- Decision:
- Fixed-in:
