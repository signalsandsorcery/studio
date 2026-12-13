# Decisions Log (verbatim user verdicts)

## 2026-06-09 — B-004/B-005 approved; CLI direction set

User: **"Lets go with you recommendation on 1 & 2, what about 3 though? What is the best user experience. Its really important to me that users don't have much to setup"**

1. **B-004 (layers deletion, ~12.4k LOC) APPROVED** — execute per packet once the auth WIP is committed.
2. **B-005 (renderer dead cluster, ~5.0k LOC) APPROVED** — same precondition (the WIP touches analytics files adjacent to the Conversation* cluster — exactly the collision the precondition guards).
3. **API-013 CLI**: user prioritizes zero-setup UX. Recommendation adopted: **embedded sas-app/cli is canonical** (ships with the app; auto-discovers every tool from /api/v1/actions so it never drifts; carries the Errantry legibility investment). sas-cli is private:true/unpublished/undocumented → zero users → deprecate now, archive/remove in Phase 4. Port its best human ergonomics (help structure, output formatting) into the embedded CLI, measured by Errantry. Proposed follow-up feature (needs separate OK): in-app "Install `sas` command line tool" button (VS Code-style symlink wrapper over the app's bundled runtime via ELECTRON_RUN_AS_NODE) so end users never need Node/npm.

## 2026-06-09 — Blanket approval of S1/S2 recommendations

User: **"move forward with all your recomendations"** (in response to the S1 summary decision queue + S2 progress). Interpreted as authorizing, with recommended option where options were listed:
1. B-002 bug-fix batch: APPM-040 (engine_track_id+scoped queries in tools-mcp), DB-070 (drop unscoped plugin-host fallback ×3), APPM-011 (scope dormant cleanupEmptyScenes UPDATEs) + mechanical type fixes DB-011/DB-012.
2. APPM-071: bind api-server + mcp-server to 127.0.0.1 (env-overridable), replace CORS `*` with localhost-origin allowlist. Push-bridge verified safe (targets localhost, has SAS_API override).
3. ENG-001: OE → pinned submodule at the locally-checked-out SHA; drop .gitignore rule; document init steps.
4. SEC-001: keep .env.test tracked with fixtures-not-secrets header. CLI-002: untrack generated test.db + gitignore. CLI-001: add sas-gateway/conftest.py env shim (new file). TOOL-002 option (a)-additive: NEW self-contained smoke script + fixture; parity_*.sh left intact as optional reference mode. DOC-004: move internal notes to gitignored notes-private/ (files preserved on disk).
5. B-003 deletion batch: high-confidence dead clusters, each item only if the full 6-point bar passes; anything with live or test references stays.

## 2026-06-09 — Campaign operating model (AskUserQuestion)

1. **Fix policy** → "Tiered (Recommended)": Tier A auto-apply (docs, comments, .gitignore, pure test additions, audit tracker). Tier B batched approval (lint fixes, dead-code deletion with verification bar, mechanical refactors). Tier C per-item consult (anything behavioral, restructuring, API/IPC/SDK surface, migrations, native rebuilds).
2. **Commits** → "Yes, commit freely (Recommended)": standing authorization to commit to fable-refactor (prefixes: audit:/docs:/fix:/test:). Never push, never touch other branches, never commit in submodules without asking.
3. **Errantry** → "Pre-authorize full runs": run full Errantry/Errantry-PI suites whenever agent-surface text changes, without asking each time.
4. **Priorities** → "Code audit first (Recommended)": deep dive for bugs/perf/smells/dead code/test gaps across all repos, fixing as authorized; OSS mechanics (licensing files, CI, history/topology decisions, public-repo migration) after the code is solid.

## 2026-06-09 — Plan approval (ExitPlanMode)

Plan approved as written. Plan-approval explicitly authorizes the Phase-1 named fixes: root CLAUDE.md test-table correction, root README/Makefile dead-reference removal, and `.gitmodules` repair (add Errantry + sas-sample-generator, remove sas-m4l-server + m4llm-login, SSH→HTTPS). OE pin (ENG-001) and gateway `.env.test` (SEC-001) explicitly NOT auto-fixed — need decisions.
