# B-004 — Delete the dead layers architecture (~12.4k LOC) [AWAITING APPROVAL]

## What

Remove `src/layers/**` (65 files), `src/services/project-context/**` (the old DAW .rpp parsers + monitor + cache), and the three orphaned renderer files (`LayeredLLMServiceFactory.ts`, `test-query-handler.ts`, `test-ipc-handler.ts`), plus their ~27 test files.

## Evidence (the 6-point bar)

1. **Tooling**: knip flags layers/index.ts, tracking-middleware.ts, planning-llm-analyzer.ts, project-context files (configured run S2).
2. **Call-graph**: W4c top-down trace from every live entry point (mcp-server, api-server, CLI, renderer UI, music-engine) — zero reach. Real planning: plan-tools → plan-builder.ts → plan-executor.ts → ToolRegistry.
3. **Chokepoint grep (orchestrator-verified S4)**: only importers of the factory/orchestrator are test-{query,ipc}-handler.ts; NOTHING imports those two.
4. **String-form check**: pending at execution (per the W4 catalog: tool names, IPC channels, skill names — layers register none of these; re-verify at delete time incl. ../sas-chat-plugin + Errantry specs).
5. **Gate**: full tsc + jest after removal (the ~27 layer tests delete with their subjects).
6. **User approval**: THIS PACKET. Restructuring-scale (12.4k LOC + deleting existing tests) → explicitly outside the earlier blanket approval.

## Contents (from W4c map, abridged)

- Tier 1 safe (≈3.3k LOC): analyzers (planning-llm-analyzer, mock-llm-analyzer), tracking-middleware, layers/index, OldDAW-patterns, OldDAW-plan-templates, synth/effect-selector + surge-preset-map + fx-chain-preset + preset-matcher services, intent-analysis.layer.
- Tier 2 (≈7.3k LOC): planning.layer (1,780), orchestrator (736), tool-execution/validation/response-formatting/retry-recovery layers, layered-llm-service, project-context service + rpp parsers, LayeredLLMServiceFactory + test handlers.
- Tier 3 scaffolding (≈1.8k LOC): layer.factory, layers/types, base/interfaces, utils — go with the rest (nothing else uses them).
- Known contents that die with it: OldDAW-era logic, "steveN" debug markers, an unreachable setInterval leak, an undefined handleError() call (API-086..089 become moot).

## Execution preconditions

- User approves this packet.
- The in-flight auth/token-refresh WIP is COMMITTED (avoid concurrent-tree deletions).
- Re-run string-form greps at execution time against the landed tree.
- **Packaging proof (verified S4)**: `dist/layers` is NOT in package.json build.files — every shipped production build has ALWAYS excluded the layers and the app works. (4th independent confirmation.) Bonus: src/services/project-context DOES ship today via `dist/services/**` as dead weight — deleting it slims the package.

## Rollback

Single revert commit; no data, no migrations, no API surface involved.
