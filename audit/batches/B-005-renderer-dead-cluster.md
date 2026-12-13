# B-005 — Delete the dead renderer cluster (~5.0k LOC) [AWAITING APPROVAL]

## What

- 13 dead components (1,761 LOC): BridgeInstaller, CommandPreview, ConnectionMonitor, CrashInfo, DeckBusToggle, FeatureFlagsPanel, MCPDebug, MCPToolsList, OfflineIndicator, SamplePackDownloader, SceneNavigator (base — VerticalSceneNavigator stays), TrackRoleIcon, PersistenceDebugPanel.
- Cascade pair: MCPStatus.tsx (39 — all other "references" are the identically-named Redux TYPE; rename type at delete) + MCPSetupGuide.tsx (144 — only consumer is MCPStatus).
- SetupWizard.tsx (314 — orphaned older version; SetupWizard/ folder + SetupWizardPage are the live path; consider renaming folder to avoid future collision).
- Services/hooks/utils (~3.0k LOC): Conversation{Analyzer,Insights,ReportGenerator,SuccessAnalyzer}, MCPTrackingBridge, useConversationTracking, useVoiceControl, apiKeyValidator, commandQueue, toolNameMapper, llm/reasoning-prompt + llm/index barrel, polyfills/{fs,fs-promises,os}, utils/debug-config.
- KEEP: conversation-tracker.js (root, live via main handler — see BLD-004), ConversationPipelineTracker, VerticalSceneNavigator, SetupWizard/ folder.

## Evidence (6-point bar status)

1. knip flagged most (configured run S2); W5b caught 10 more knip missed.
2. Per-file verification S4: JSX `<Component` grep + import grep + React.lazy/dynamic-import string grep across src/ — zero references (full tables in findings/REND-renderer.md + S4 transcript).
3. String-form check: pending at execution (component names in route tables/settings keys unlikely — verify per the W4 catalog incl. ../sas-*-plugin + Errantry).
4. Gate: full tsc + jest after removal; dead files' tests (if any) delete with them.
5. This packet.
6. User approval: PENDING.

## Preconditions

- User approves; auth WIP committed first (same as B-004).
- Execute together with or after B-004 (one gate run can cover both).

## Rollback

Single revert; no data/migrations/API surface.
