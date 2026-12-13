# Dead-code candidates (configured sweep, S2 2026-06-09, sha 751f53cd)

Tools: `npx knip --config ../audit/tooling/knip.json` (from sas-app/), `npx ts-prune`, `npx depcheck`. Raw: /tmp/knip-configured.log (volatile — regenerate as needed).

**RULE: nothing here is deletable without the 6-point bar in 00-INDEX.md.** Known false-positive proof: knip flags `src/main/test-server.ts`, which is the conditionally-loaded Errantry bridge (`ENABLE_TEST_SERVER=true`) — dynamic/string-keyed loading is invisible to knip.

## knip: 52 unused files (curated highlights, full list in raw log)

| Cluster | Files | Notes |
|---|---|---|
| Conversation analytics (renderer) | ConversationAnalyzer, ConversationInsights, ConversationReportGenerator (968 LOC!), ConversationSuccessAnalyzer, MCPTrackingBridge, useConversationTracking, layers/middleware/tracking-middleware | looks like a retired analytics feature — big win if confirmed |
| MCP/relay leftovers (main) | automation-server.ts, embedded-relay-server.ts, mcp-relay-client.ts, plugin-connector-worker.ts | pre-native-MCP (DeclarAgent era?) |
| Renderer components | BridgeInstaller, CommandPreview, ConnectionMonitor, CrashInfo, DeckBusToggle, FeatureFlagsPanel, MCPDebug, MCPSetupGuide, MCPStatus, MCPToolsList, OfflineIndicator, SamplePackDownloader, SceneNavigator, SetupWizard(+index), TrackRoleIcon, PersistenceDebugPanel | cross-check in W5 renderer wave |
| LLM/services (renderer) | apiKeyValidator, commandQueue, llm/index, llm/reasoning-prompt, toolNameMapper, useVoiceControl, polyfills/{fs,fs-promises,os}, utils/debug-config | |
| Confirmed elsewhere | migrations/020_rename_OldDAW_to_engine.ts (DB-010), music-engine/services/rfxchain-preset-service.ts (DB-091 dup of live src/services copy) | |
| FALSE POSITIVES (do not delete) | test-server.ts (Errantry bridge, env-conditional) | add to knip ignore next refresh |
| Index/barrel files | audio-engine/{engine-selector,index}, layers/index, music-engine/index, models/index, plugins/sdk/index, renderer/services/llm/index | verify barrels aren't consumed by plugins/SDK string paths |
| Unclear | midi-generator.service.ts (W3c says midi/ live via planning layer — partial use?), shared/types/{audio-device,tool-results}.types, types/preset-selection | needs per-file trace |

## knip: dependencies

- Unused deps (6): `bufferutil`, `electron-updater`, `fast-glob`, `utf-8-validate`, `winston`, `ws` (bufferutil/utf-8-validate are ws optional peers — they go together; electron-updater may be release-config-referenced — verify in W10)
- Unused devDeps (12) + unlisted binaries (3): see raw log; tailwind/postcss family likely config-loaded false positives
- depcheck missing: `@jest/globals`, `jest-mock` used by 2 tests but undeclared

## knip: exports

220 unused exports + 289 unused exported types + 49 duplicate exports — bulk; triage per-wave (W4 tools, W5 renderer), not as one batch.

## Process

Candidates feed wave-specific verification (W5 renderer cross-check next). First deletion batch (B-00x) should start with the highest-confidence cluster: Conversation* + relay leftovers + DB-010 + DB-091, each with monorepo-wide grep evidence (incl. submodules + string forms).
