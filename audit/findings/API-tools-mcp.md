# Findings — tools, registry, API/MCP/CLI surface, layers (W4, completed S4 2026-06-09)

W4a = registry/API/MCP/CLI (API-010..049) · W4b = tools+workflows (API-050..079) · W4c = layers liveness (API-080..099).

## Headline verdicts

- **src/layers/ is a dead architecture stratum (~12.4k LOC)** — see API-080 + batch proposal `audit/batches/B-004-layers-deletion.md`. Triple-verified: knip + W4c top-down call-graph + orchestrator chokepoint grep (layers ← LayeredLLMServiceFactory ← test-{query,ipc}-handler ← **nothing**). Real planning path: mcp/api → plan-tools → plan-builder.ts → plan-executor.ts → ToolRegistry.
- **Tools-layer contract discipline is GOOD** (W4b): mkRemediation everywhere, requireProjectAsync/findTrackBySelector routing respected, no ad-hoc name finds, barLength threads correctly to setSceneBars + generateContractFromPrompt, role lists single-sourced. No critical violations.
- **Two CLIs exist** (decision needed): sas-app/cli (683 LOC, embedded, minimal generic dispatch — what `npm run build:cli && npm link` installs) vs ../sas-cli (1,308+ LOC standalone, commander-based, rich subcommands). Both speak the same HTTP API. Risk: contributors find the wrong one. → DECISION: pick canonical, deprecate/document the other.
- Correction log: W4c's claim "src/main/workflows does not exist" was WRONG (it exists; W4b audited it). The layers verdict was re-verified independently and stands.

## P1–P2 (live code)

### API-080 src/layers/ + project-context + the old DAW stratum: dead architecture (~12.4k LOC + ~27 test files)
- Severity: P1 (open-source readiness: a contributor's biggest source of confusion)   Category: dead-code   Tier: C (restructuring-scale deletion → B-004)   Status: needs-decision   Verified: yes (3 independent methods)
- Files: src/layers/** (65 files), src/services/project-context/** (.rpp parsers — the old DAW era), src/renderer/services/{LayeredLLMServiceFactory,test-query-handler,test-ipc-handler}.ts
- Evidence: zero live entry points; only importers are two renderer test-handler files that themselves have zero importers. Contains OldDAW-era patterns/templates (app is OE since Migrations 020/033), debug markers ("steve1"…), a setInterval autosave loop, and an undefined handleError() call — all unreachable.
- Proposed fix: B-004 deletion batch after user OK + after auth WIP lands. The deprecated bugs found inside (API-086..089) are MOOT if deleted — do not fix them first.

### API-010 /api/v1 express.json() has no explicit size limit
- Severity: P2   Category: security   Tier: B   Status: open
- Files: src/main/api-server.ts:~214 (mcp-server sets `{limit:'5mb'}`; api-server uses default)
- Proposed fix: `express.json({ limit: '2mb' })` for symmetry.

### API-011 No rate limiting on /execute
- Severity: P2 (was P1 pre-localhost-bind; APPM-071 fix mitigates)   Category: security   Tier: C   Status: open
- Proposed fix: lightweight per-client token bucket; pairs with the consent-dialog rate-limit idea (APPM-085).

### API-012 SSE broadcast JSON.stringify uncaught
- Severity: P2   Category: bug   Tier: B   Status: open
- Files: src/main/api-server.ts:~458 — circular/non-serializable event kills the write silently.

### API-014 deck:play awaits engine ops with no timeout
- Severity: P2   Category: bug   Tier: C   Status: open (needs runtime confirmation)
- Files: src/main/ipc-handlers/deck.ts:82+ — stalled engine RPC hangs the IPC call indefinitely.

### API-017 DomainEventBus listener-throw semantics unverified at emit site
- Severity: P2   Category: bug   Tier: B   Status: open (verify bus catches listener errors)
- Files: src/main/services/tool-registry.ts:~190

### API-050 N+1 engine RPC in generate_scene_midi_bulk onlyEmpty path
- Severity: P2   Category: perf   Tier: B   Status: open
- Files: src/main/tools/generation-bulk-tools.ts:114-131 (`getTrackInfo` per track in a loop)

### API-053 Five tool modules with zero tests
- Severity: P2   Category: test-gap   Tier: A (pure test additions)   Status: open
- Files: batch-fx-tools.ts, export-audio.ts, fx-tools.ts, job-tools.ts, musical-context-tools.ts

### API-018 idempotencyKey format unvalidated
- Severity: P2→P3   Category: smell   Tier: B   Status: open
- Files: src/main/services/idempotency-cache.ts — document expected entropy; optional validation.

## P3 / minors

- API-013 dual-CLI consolidation (decision item — see headline).
- API-015 render-cache lookup logic still duplicated at 3 call sites (extraction exists, migration unfinished).
- API-016 /actions?scope=bad silently ignored — return 400.
- API-019 MCP dispatch flattens OperationResult (remediation fields lost in text serialization) — agent-legibility cost; candidate for Errantry-measured improvement.
- API-020 registry overwrite warning lacks collision inventory.
- API-051/052 duplicated clampInt (×3) + fail() helpers (×2) → lib/ extraction batch.
- API-054 no automated "registered tool without test file" check.

## String-keyed name catalog (DELETION-BAR REFERENCE — consult before ANY deletion)

| Registry | Where registered | Looked up via | Grep before deleting |
|---|---|---|---|
| Tool names (~180) | ToolRegistry.register (register-all-tools.ts + plugin skills) | HTTP /execute action, MCP sas_run, CLI argv[0], chat-plugin, Errantry specs | tool name string, monorepo-wide incl. ../sas-chat-plugin, errantry-tests*/ |
| IPC channels (~59 handle sites) | ipcMain.handle in src/main/handlers/* + ipc-handlers/* | preload invoke strings | channel string in preload + renderer |
| MCP tools (8) | mcp-server.ts registerTool | external MCP clients (Cursor/Claude Desktop configs) | name in mcp-server tests + docs |
| Skill names | SKILL.md frontmatter via skill-loader | host.listAgentSkills / chat-plugin getSkills | skill name in plugin repos |
| Domain events (~15) | shared/types/domain-events.ts union | registry emit + renderer/API SSE subscribers | event string in renderer + api-server |
| Plugin ids | plugin manifests | PluginRegistry/plugin_data scoping keys | plugin id in DB keys (`plugin_data`), settings |
