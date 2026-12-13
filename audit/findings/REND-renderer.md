# Findings — sas-app renderer (W5, completed S4 2026-06-09)

W5a = workstation/contexts (REND-010..039) · W5b = dead-component verification + test ranking (REND-040..069) · W5c = hooks/llm/IPC (REND-070..099).

## Headline verdicts

- **~5.0k LOC of confirmed-dead renderer code** → batch proposal `audit/batches/B-005-renderer-dead-cluster.md` (13 components + MCPStatus/MCPSetupGuide cascade + old SetupWizard.tsx + Conversation* analytics services + orphaned hooks/utils/polyfills). All verified by per-file JSX/import grep, not just knip.
- **IPC drift: NONE** — all renderer `electronAPI.*` calls map to preload exposures (W5c census, 265 methods/41 namespaces). APPM-080's parity script remains worthwhile as a regression guard, not a fix.
- **Live LLM chain** (corrected from W5c's sloppy step 1): chat-plugin / TrackedLLMService → GeminiProvider → `electronAPI.gateway.geminiChatCompletion` IPC → main (Clerk JWT) → sas-gateway. No API keys in the renderer. (The "LayeredLLMServiceFactory" path W5c named is the DEAD B-004 stratum.)
- **Refuted claims** (do not re-report): REND-013 "early-return listener leak" (misreads React semantics — prior effect's cleanup runs before re-run); REND-021 "no error boundary around plugins" (PluginErrorBoundary lives inside PluginAccordionSection.tsx:36); REND-032 "sceneRenamed fires to nowhere" (listeners in PerformanceSceneCard:179 + PerformanceTransitionCard:283).

### REND-001 Renderer test coverage gap (seed) — now actionable
- Status: open, refined by W5b ranking. Top zero-coverage user-critical components: **ToolValidator** (gates all tool execution), **ProjectSelector** (project CRUD entry), **TitleBar**, **Settings** (persistence). Tier A: add 1 high-value smoke test each, then extend.

## P2 — live-code findings (calibrated)

### REND-014 Scanner-listener retry loop gives up permanently after 5s
- Severity: P2   Category: bug   Tier: B   Status: open
- Files: src/renderer/components/LoopWorkstation.tsx:~1280-1350 (empty-deps effect; 10 retries × 500ms, no re-arm on reconnect)

### REND-015/020/023/033 Post-unmount/stale-project async cluster in LoopWorkstation
- Severity: P2   Category: bug   Tier: B   Status: open
- Files: LoopWorkstation.tsx:937-972 (debounced reloadTracks not cancelled in-flight; not keyed by project), :2356-2376 (150ms playback-check setTimeout unstored)
- Proposed fix: one batch — track in-flight + project id; clear timers on unmount/project switch.

### REND-016 AudioRoutingContext device-change listener recreated on every config change
- Severity: P2   Category: smell   Tier: B   Status: open
- Files: src/renderer/contexts/AudioRoutingContext.tsx:328-379 (dep on whole `config`; ref pattern fixes it; brief missed-event window on resubscribe)

### REND-012/018/019/027 Context re-render perf cluster (PerformanceStackContext + LoopWorkstation)
- Severity: P2   Category: perf   Tier: B/C   Status: open
- Evidence: 31-dep contextValue memo with per-render callbacks; Maps in context value; `project?.scenes` fresh array per setProject invalidating downstream memos; listener effects depending on volatile callbacks.
- Proposed fix: split state/callback contexts, stabilize callbacks, normalize Maps — one focused refactor batch (Tier C: touches behavior-adjacent render timing).

### REND-022 syncEngineState guard can wedge if an IPC call hangs
- Severity: P2   Category: bug   Tier: B   Status: open
- Files: PerformanceStackContext.tsx:217/1659 (isSyncingRef never times out)

### REND-024 playing-state flicker race between 200ms poll and transition events
- Severity: P2→P3   Category: smell   Tier: C   Status: open (visual glitch only)

### REND-025 AudioRoutingContext startInputMonitoring ignores `cancelled` flag
- Severity: P2→P3   Category: smell   Tier: B   Status: open (fire-and-forget with catch; no state write on resolve — verify before fixing)

### REND-071 useKeyboardShortcuts re-registers keydown listener every render when callers pass literal arrays
- Severity: P2   Category: perf   Tier: B   Status: open — NOTE: one caller is WorkstationPage.tsx which has USER WIP; defer that file until it lands
- Files: src/renderer/hooks/useKeyboardShortcuts.ts:111 + callers (KeyboardShortcuts.tsx, WorkstationPage.tsx)

### REND-072 JSON.parse on LLM tool-call arguments without try/catch
- Severity: P2   Category: bug   Tier: B   Status: open
- Files: src/renderer/services/TrackedLLMService.ts:63

### REND-076 GeminiProvider silently truncates >128 tools (console.warn only)
- Severity: P2→P3   Category: smell   Tier: B   Status: open (curation keeps default surface far below 128; matters only if un-deferring en masse)

### REND-011/080 Engine-state polling interval churns on dependency changes
- Severity: P3 (recreate-after-cleanup is correct React; cost is churn + brief gaps)   Category: smell   Tier: B   Status: open
- Files: PerformanceStackContext.tsx:1960-1972 (stabilize resolveNextSequencerItem)

## P3 / minors (live code)

- REND-010 listener cleanup pattern fragile (works today; add lint guard idea → pairs with APPM-080 script).
- REND-017 plugin panel order: TWO hardcoded in-sync sources (src/plugins/index.ts sortOrder + LoopWorkstation JSX order) — confirmed still true; derive JSX order from registry someday.
- REND-026 no virtualization for large scene/track lists.
- REND-028 accessibility: accordion toggles lack aria-labels (one sweep later).
- REND-029 `false &&` disabled branches in LoopWorkstation:3418,3433 — document or remove (deletion-bar).
- REND-031 `(window as any).mutations` cast — type the namespace.
- REND-079 orchestration/policy.ts silent localStorage catch — has an explanatory comment; informational.
- REND-050 TrackInput-copy.test.tsx — diff vs primary, merge/delete in a batch.
- REND-081 TRACK_FILTERING debug gating verified CORRECT (informational, positive).
- NEW → BLD-004 (filed here, lives in BLD file): conversation-tracker.js (1,136 LOC, repo root, ALIVE — loaded by src/main/conversation-tracker-handler.ts via `process.resourcesPath/app/conversation-tracker.js`) is NOT covered by package.json build.files → likely missing/broken in packaged builds. W10 verifies packaging behavior + decides bundling properly vs retiring the tracker.

## Moot-if-deleted (target code is in B-004/B-005 — do NOT fix first)

- REND-073/077 (useConversationTracking stale-closure/loop) → B-005 deletes the hook.
- REND-074 (ConnectionMonitor token parse) → B-005 deletes the component.
- REND-075 (useVoiceControl unawaited restart) → B-005 deletes the hook.
- REND-078 (test-query-handler uncaught) → B-004 deletes the file.

## W5b verdict tables (summary; full evidence in agent transcript S4)

- DEAD components (13, 1,761 LOC): BridgeInstaller 283, CommandPreview 76, ConnectionMonitor 386, CrashInfo 77, DeckBusToggle 162, FeatureFlagsPanel 91, MCPDebug 93, MCPToolsList 87, OfflineIndicator 38, SamplePackDownloader 329, SceneNavigator 292 (VerticalSceneNavigator is the live one), TrackRoleIcon 102, PersistenceDebugPanel 186 (src/components/).
- CASCADE: MCPStatus.tsx 39 (only refs are the Redux TYPE of the same name — rename type on delete) → MCPSetupGuide.tsx 144 (alive only via MCPStatus).
- SetupWizard.tsx 314 = orphaned older version; SetupWizard/ folder + SetupWizardPage are the live path.
- DEAD services/hooks/utils (~3.0k LOC): ConversationAnalyzer 393 + ConversationReportGenerator 968 + ConversationInsights 307 + ConversationSuccessAnalyzer 178, MCPTrackingBridge 87, useConversationTracking 154, useVoiceControl 117, apiKeyValidator 27, commandQueue 229, toolNameMapper 54, llm/reasoning-prompt 49 + llm/index, polyfills/{fs,fs-promises,os} 76, utils/debug-config 35.
- ALIVE (keep): conversation-tracker.js root module (see BLD-004), ConversationPipelineTracker (used by TrackedLLMService).
