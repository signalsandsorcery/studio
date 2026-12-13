# Audit Index — Signals & Sorcery OSS-Prep Campaign

Working branch: `fable-refactor`. Commit prefixes: `audit:` `docs:` `fix:` `test:`. Never push; never commit inside submodules without asking.

## Operating model (user-approved 2026-06-09)

- **Tier A** (auto-apply): docs, comments, .gitignore, pure test additions, audit tracker files. ⚠️ Comment edits still require the FULL gate: this repo has static-analysis tripwire tests that pin literal comment text (proven S2: ipc-deck-play-integration.test.ts pins the deck.ts DECK INDEPENDENCE RULE block).
- **Tier B** (batched approval via `batches/B-NNN-*.md`): lint fixes, dead-code deletion (6-point bar), mechanical refactors, devDep installs.
- **Tier C** (per-item consult): behavior changes, restructuring/god-file splits, API/IPC/SDK surfaces, migrations, native restage, submodule/topology changes, history rewrites.
- Errantry: smoke free; full token-costing runs pre-authorized when agent-surface text changes.
- Severity: **P0** unpublishable/clone-breaking · **P1** first-contributor-hits-it · **P2** quality debt · **P3** post-release.

## Dead-code deletion bar (all 6 required)

1. knip + second tool agree (TS) / no grep refs + absent from CMake sources (C++)
2. Monorepo-wide grep incl. submodules for symbol, filename, AND string forms (string-keyed ToolRegistry + IPC channels are false-positive traps — use the W4 string catalog)
3. Manual check of reflective surfaces: IPC maps, preload exposure, migrations, plugin manifests
4. Full gate green after removal
5. Listed in a batch with evidence
6. User approves the batch

Never-delete-without-Tier-C: migrations, SDK exports, IPC handlers, preload APIs, referenced `@deprecated` code.

## Findings dashboard

| Area file | Open | Needs-decision | Fixed | Notes |
|---|---|---|---|---|
| findings/APPM-app-main.md | 27 | 0 | 4 (011/040/046/071) | W2 done; +APPM-091 (user-WIP flaky test, monitor) |
| findings/REND-renderer.md | 18 | 1 (B-005) | 0 | W5 done S4; ~5.0k LOC dead → B-005; IPC drift NONE; 3 claims refuted; 4 moot-if-deleted |
| findings/SDK-plugins-sdk.md | 20 | 2 (B-008; texture decision) | 0 | W8 done S6; no back doors; B-008 = submodule work, needs OK |
| findings/TOOL-audio-tool.md | 1 | 0 | 1 (TOOL-002 → smoke.sh) | TOOL-001 unit tests still open; no --help (W7) |
| findings/STEM-stem-splitter.md | 1 | 0 | 0 | |
| findings/DB-music-engine.md | 22 | 0 | 3 (070/011/012) | W3 done; atomicity + runner verified SOUND |
| findings/DOC-docs-meta.md | 2 | 0 | 4 (001/002/003/004) | DOC-005/006 land in Phase 5 |
| findings/BLD-build-release.md | 2 | 0 | 1 (BLD-003) | BLD-001 pack size + BLD-002 stray binary → Phase 4/W10 |
| findings/LIC-licensing.md | 2 | 0 | 0 | Phase 4 |
| findings/SEC-secrets.md | 1 | 0 | 1 (SEC-001) | SEC-002 history scan → Phase 4 |
| findings/ENG-audio-engine.md | 35 | 1 (B-006) | 1 (ENG-001 pinned) | W6 done S5; RT-safety cluster verified verbatim → B-006 packet |
| findings/API-tools-mcp.md | 17 | 2 (API-080→B-004; API-013 dual-CLI) | 0 | W4 done S4; tools-layer contracts VERIFIED GOOD; layers = 12.4k LOC dead (4× confirmed) |
| findings/CLI-cli-gateway.md | 0 | 0 | 1 fixed + 1 invalid | CLI-001 fixed; CLI-002 wontfix |

ID ranges: each wave's subagents get reserved blocks (e.g. APPM-010..049 / APPM-050..099) so parallel reviews never collide.

## Finding record format

```markdown
### <ID> <title>
- Severity: P0|P1|P2|P3   Category: bug|perf|smell|dead-code|portability|security|licensing|test-gap|docs|api-usability
- Tier: A|B|C   Status: open|needs-decision|approved|in-progress|fixed|verified|wontfix|deferred
- Files: <path:lines>
- Evidence: <2-4 lines>
- Proposed fix: <1-3 lines>
- Decision: <verbatim user verdict + date, or blank>
- Fixed-in: <sha>
```
