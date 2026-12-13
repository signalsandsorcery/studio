# Findings — sas-app main process (W2, completed S1 2026-06-09)

W2a = binding/loop-project layer · W2b = engine-load/IPC handlers · W2c = preload/plugin-host/servers.
"Verified: yes" = orchestrator re-checked the code directly. Unverified items re-check at fix time.

## P1 — fix before open-sourcing

### APPM-011 Unscoped `UPDATE tracks SET scene_id = NULL` in cleanupEmptyScenes (×2) — DORMANT
- Severity: P1→P2 (dormant; call site disabled — see DB-046)   Category: bug   Tier: C (batch B-002)   Status: **fixed** (1fc3e9be: both UPDATEs + the LEFT JOIN track-count scoped by project_id; method remains disabled — its fate still rides with DB-046)   Verified: yes
- Files: src/music-engine/services/project-binding-service.ts:~2706, ~2727 (call site :2658-2660 disabled)
- Evidence: `UPDATE tracks SET scene_id = NULL WHERE scene_id = ?` — no `AND project_id = ?`. Violation of the CLAUDE.md scoping rule; would orphan tracks in OTHER projects if re-enabled as-is.
- Proposed fix: scope both statements now (harmless while dormant) + decide the method's fate with DB-046; regression test with two seeded projects if re-enabled.

### APPM-040 persistTrackGenerationError queries dead column `guid` + unscoped display_name fallback
- Severity: P1   Category: bug   Tier: C (batch B-002)   Status: **fixed** (1fc3e9be: engine_track_id + project_id scoping, no-project safe no-op; +5 regression tests in tools-mcp-error-persistence.test.ts)   Verified: yes
- Files: src/main/ipc-handlers/tools-mcp.ts:22-24 (merged APPM-041)
- Evidence: `SELECT id FROM tracks WHERE guid = ?` — tracks has no `guid` column (Migration 033 renamed OldDAW_guid→engine_track_id; database.ts confirms). better-sqlite3 throws at prepare → generation-error persistence is broken whenever trackGuid is provided; the display_name fallback lacks project_id scoping.
- Proposed fix: query `WHERE engine_track_id = ? AND project_id = ?`; scope the display_name fallback; add test. (Explains "error icon never appears after failed MIDI gen.")

### APPM-071 HTTP API + MCP server bind all interfaces with CORS `*`, no auth
- Severity: P1   Category: security   Tier: C   Status: **fixed** (cf441eb9: both bind 127.0.0.1 by default with SAS_API_BIND_HOST/SAS_MCP_BIND_HOST overrides; CORS echoes only explicit localhost origins. push-bridge verified unaffected. Bearer-token auth remains a P3 follow-up option)   Verified: yes
- Files: src/main/api-server.ts:165 (`listen(port)` — no host), :212 (`Access-Control-Allow-Origin: *`); src/main/mcp-server.ts:440 (`listen(port)`) (merged APPM-073, APPM-074, APPM-082)
- Evidence: both servers are reachable from the LAN and from any webpage's JS (CORS `*` on a tool-execution endpoint → drive-by POST to /api/v1/execute; consent dialogs gate only fs/shell tools, not scene/track mutations).
- Proposed fix: bind `127.0.0.1` + drop wildcard CORS (allow only explicit localhost origins) + optional bearer token file (~/.signals-and-sorcery/). **Decision needed: sas-push-bridge or any other device-local client may rely on LAN access to :7655 — confirm before tightening.**

### APPM-043 Quit path can lose last-moment mutations / leave engine work unawaited
- Severity: P1   Category: bug   Tier: C   Status: open   Verified: no (plausible, needs runtime confirmation)
- Files: src/main/index.ts:~1423-1464 (merged APPM-051)
- Evidence: before-quit flushes debounced save then engine.projectSave(); mutations between flush and save can be lost; `mcpManager.execute('dsl_stop')` is fire-and-forget right before `mcpManager.stop()`.
- Proposed fix: W2 follow-up — trace quit ordering, hold a mutation lock across flush+save, await dsl_stop or drop it.

### APPM-042 Engine auto-restart: `setTimeout(() => this.start(), 2000)` unhandled rejection
- Severity: P1→P2   Category: bug   Tier: B   Status: open   Verified: no
- Files: src/main/services/audio-engine-manager.ts:~283-291
- Evidence: failed restart attempt rejects with no catch → silent dead engine (recovery gives up without reporting).
- Proposed fix: `.catch()` + surface a renderer notification on final failure.

## P2 — quality debt (verified subset first)

### APPM-070 preload engine.removeAllListeners() omits `project:reset`
- Severity: P2   Category: bug   Tier: B   Status: open   Verified: yes
- Files: src/preload/index.ts:224 (registration), :248-261 (cleanup list — 12 channels, project:reset missing)
- Note: per-listener unsubscribe IS returned at :225, so only consumers of removeAllListeners() leak. 1-line fix (batch).

### APPM-072 ERRANTRY_AUTO_CONSENT=1 bypasses ALL consent dialogs, even in packaged builds
- Severity: P2   Category: security   Tier: B   Status: open   Verified: no
- Files: src/main/services/agent-consent.ts:~102-125
- Proposed fix: honor only when app is not packaged (`!app.isPackaged`) or NODE_ENV=test; log loudly when active.

### APPM-012 LoopProjectService transport poll interval has no dispose path
- Severity: P2   Category: bug   Tier: B   Status: open   Verified: no
- Files: src/music-engine/services/loop-project-service.ts:71, ~285-293

### APPM-019 ProjectStateScanner `.on()` handlers never unregistered on service teardown
- Severity: P2   Category: bug   Tier: B   Status: open   Verified: no
- Files: src/music-engine/services/project-binding-service.ts:~161-186

### APPM-013/014 Scanner started via unawaited dynamic import; failure leaves no state flag
- Severity: P2   Category: bug   Tier: B   Status: open   Verified: no
- Files: src/music-engine/services/project-binding-service.ts:~201-207

### APPM-018 In-memory chord progression "preserved" over DB but never written back
- Severity: P2   Category: bug   Tier: C   Status: open   Verified: no
- Files: src/music-engine/services/loop-project-mixins/track-crud.ts:~65-160 — divergence survives until next reload then is lost.

### APPM-021 syncProjectState tempo/timeSig updates not transaction-wrapped with track updates
- Severity: P2   Category: bug   Tier: C   Status: open   Verified: no
- Files: src/music-engine/services/project-binding-service.ts (sync path)

### APPM-022 Scanner falls back to display_name matching for bound tracks
- Severity: P2   Category: smell   Tier: C   Status: open   Verified: no (known design: name fallback is documented for GUID-less tracks; audit = tighten to grace-period-only)
- Files: src/music-engine/services/project-scanner.ts:~240-308

### APPM-016 reloadTracks O(n²) filtering over full track list per scene
- Severity: P2   Category: perf   Tier: B   Status: open   Verified: no
- Files: src/music-engine/services/loop-project-service.ts:~1066-1150

### APPM-044 track-id-cache verdict: LIVE compat layer, not dead code
- Severity: P2   Category: smell   Tier: C   Status: open   Verified: partially (callers grep'd by W2b: project-lifecycle.ts:1284, deck.ts, fx-toggle-tools.ts)
- Resolution for DB-001: keep; schedule full migration to DB-column lookups as a Tier-C proposal. DO NOT delete.

### APPM-047 Crash-recovery handler fires on TCP-ready, before engine fully settled
- Severity: P2   Category: bug   Tier: C   Status: open   Verified: no
- Files: src/main/services/audio-engine-manager.ts:~323-332

### APPM-050 binding:bindWithPath updates DB but never broadcasts state change to renderer
- Severity: P2   Category: bug   Tier: B   Status: open   Verified: no
- Files: src/main/ipc-handlers/project-lifecycle.ts:~309

### APPM-054/055 deck:stop continues after transport-stop failure and reports success
- Severity: P2   Category: bug   Tier: B   Status: open   Verified: no
- Files: src/main/ipc-handlers/deck.ts:~916-970

### APPM-077 Preload is a pass-through bridge: no input validation on ~200 channels
- Severity: P2   Category: security   Tier: C   Status: open   Verified: no (main process does validate via tools/prereqs; preload-side guards = defense in depth)

### APPM-078 plugin-host onSharedEngineEvent unsub discipline post-160k-leak fix
- Severity: P2   Category: bug   Tier: C   Status: open   Verified: no — confirm _cleanup() ordering on same-project reopen (history: eventUnsubscribers teardown bug fixed 2026-06-05; verify no regression path remains)
- Files: src/main/services/plugin-host-impl.ts:~408-424, ~1808-1854

### APPM-080 No automated parity check between preload exposure list and renderer usage
- Severity: P2   Category: test-gap   Tier: A (new test/script)   Status: open
- Proposed: script greps renderer for electronAPI.* vs preload exposures; fails on drift both directions.

### APPM-046 prepareForPlayback semantics vs "decks independent" comment confusion — FIXED S2
- Severity: P2→P3   Category: docs   Tier: A   Status: fixed   Verified: yes (merged APPM-060)
- Resolution: deck.ts comment rewritten to state the one-directional rule accurately. NOTE: `ipc-deck-play-integration.test.ts:165-169` is a TRIPWIRE pinning three literal phrases of this comment — first rewrite broke it (caught by the full gate); final text keeps the pinned literals verbatim while correcting the semantics. Lesson recorded in 00-INDEX: comment edits require the full gate too.
- Fixed-in: (S2 commit after green gate)

## P3 / minor (one-liners)

- APPM-010 setSceneGenre `UPDATE loop_sections … WHERE id = ?` — likely OK under the id-PK exception; VERIFY loop_sections.id is a UUID PK, optionally add project_id for defense-in-depth (was reported P1; downgraded; merged APPM-015/026).
- APPM-020 track error state (`error_message`) dropped on reloadTracks mapping.
- APPM-024 addTrack retry recursion lacks re-null-check after recovery reload.
- APPM-025 checkTrackSync catch returns `syncStatus:'synced'` on error — should signal 'error'.
- APPM-048 performanceDeckStopAndReset has no runtime deck-id assertion.
- APPM-049 sync fs in IPC handlers (app-paths, project-lifecycle XML export).
- APPM-052 track-id-cache DB fallback skips silently when no project bound — add warn log.
- APPM-053 global store-handler registration guard — document or simplify.
- APPM-056 engine health-check polling unthrottled (ipc.ts:133-140).
- APPM-057 pkill in shutdown is Unix-only (portability, fine while macOS-only — document).
- APPM-058 dumpTrackIdMappings() used only by tests.
- APPM-059 no E2E test asserting transition-render-lock on ALL deck-start paths.
- APPM-075 shell-tools comments say execFile, code uses spawn (shell:false — equally safe); fix comment.
- APPM-076 shell_exec 1MB output cap is soft; process not killed early on flood.
- APPM-081 playback-rule-engine methods don't runtime-validate deck ids.
- APPM-083 plugin-host createdTrackIds grows unbounded across scene switches (intentional grace; add trim on project switch).
- APPM-084 preload cleanup methods are optional + scattered; consider one cleanup() registry.
- APPM-085 consent dialogs have mutex but no rate limit (queue flood possible).
- APPM-086 fs-tools: no symlink-traversal guard (realpath bounds-check).
- APPM-087 adoptSceneTracks verbose diagnostics — gate behind debug flag.
- APPM-088 document well-known ports 7655/19100 + override env vars.
- APPM-089 /execute should pre-validate action name against ToolRegistry before dispatch.
- APPM-090 reconcileForSoloMode stops decks sequentially — consider Promise.all.
- APPM-027 60s recentTracks grace period hardcoded in two places.
- APPM-028 deleteTrack hard-deletes (no audit trail) — by design? confirm.
- APPM-030 possible circular import loop-project-service ↔ project-scanner singleton.

### APPM-091 clerk-oauth zombie-cancellation test times out under full-suite load
- Severity: P2   Category: test-gap (flaky)   Tier: —   Status: monitor (NOT ours)   Verified: yes (passes 2× solo in 0.4s; timed out at the 5s default under parallel workers)
- Files: sas-app/src/main/auth/__tests__/clerk-oauth-flow.test.ts:238 (UNTRACKED — part of the user's in-flight auth/token-refresh WIP that landed on disk mid-S3; suite count went 536→537)
- Proposed fix: when the WIP lands, give that test an explicit timeout or fake timers. Not an audit-campaign change.

## Refuted / retracted (do not re-report)

- ~~APPM-045~~ "transition lock missing on non-loop-b path" — REFUTED: deck.ts has ONE deck:play handler; the lock check at :86-87 precedes the deck branch. Residual action folded into APPM-059 (verify deck:setActiveScene + performance-stack start paths too).
- ~~APPM-017~~ reconcileTracks scoping — self-retracted by reporter (both call sites correctly scoped).
- ~~APPM-079~~ duplicate of APPM-070.
- ~~APPM-015/026~~ merged into APPM-010.
- ~~APPM-041/051/060/073/074/082~~ merged into APPM-040/043/046/071 respectively.

## God-file split sketch (Tier C proposal — APPM-023, supersedes seed APPM-001)

project-binding-service.ts (5,242 LOC) → 6 modules: core state/cache-lock · scanner integration · project CRUD/binding · strict-binding · sync engine (incl. cleanupEmptyScenes) · DB query helpers. Shared state stays in core; modules don't cross-call. Same façade technique as the proven setup-handlers split. Present after W3 (sync engine overlaps music-engine wave).
