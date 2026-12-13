---
name: engine-bridge
description: How sas-app talks to its native engine process. AudioEngineManager (binary, port 9998-10010, args, env, health policy, restart budget, crash recovery), the EngineClient JSON-RPC client (one socket, timeouts, replay rules, error codes, coalesced reads), engine events, the three busy refusal codes, and where every log lives. Use when adding or calling an engine RPC from the app, debugging engine connection, restart, timeout or RPC_TIMEOUT problems, or reading engine and app logs.
---

# engine-bridge: the app side of the engine

Paths relative to `sas-app/`. This guide covers the engine client, process supervisor and logs. "Bridge" names in the code are residue of the app's first architecture (section 6).

## 1. The engine process (`src/main/services/audio-engine-manager.ts`)

- The `sas-core` process uses [CORE_PROFILE](../../../sas-app/src/main/services/engine-profile.ts). The binary
  lives at `resources/sas-core/<arch>/sas-core` in dev and `<process.resourcesPath>/sas-core/<arch>/sas-core`
  when packaged. `start()` checks a port occupant against the recognized engine and app process names before
  orphan cleanup. It picks a free port in 9998–10010 (`src/audio-engine/port-utils.ts`;
  `SAS_AUDIO_ENGINE_PORT` overrides), records it in `port-registry.ts`, spawns with the profile's args (`--port`,
  `--buffer-size` from electron-store `audioDevice.bufferSizeSamples`, `--use-dummy-device` when
  `SAS_ENGINE_DUMMY_DEVICE=1`, plus the core's log, crash-log and plugin-host flags), waits ≤10 s for ready.
- Stdout is tagged `[AudioEngine]`; per-call chatter is dropped unless `SAS_ENGINE_CALL_LOG=1`; an `[EngineCalls]` summary
  prints every 60 s (`:114-157`).
- **Health**: ONE periodic ping every 10 s over the shared link (`:792-967`); policy in `engine-health-policy.ts`: alive but
  message thread stalled ≥10 s = busy (no restart), ≥120 s = deadlock restart; 3 consecutive misses → restart, max 3 attempts.
  A miss is excused if the engine said anything <5 s ago or our own loop stalled ≥1 s (S-183), or the render lock is held
  or was released <5 s ago (unless silent ≥60 s, S-189).
- **Crash recovery**: after a restart the injected handler (`src/main/services/engine-recovery.ts:50`, wired at
  `src/main/ipc-handlers/project-lifecycle.ts:1118`) suppresses saves, reopens the project through the normal switch path
  and restores arrange mode; playback never auto-resumes. `stop()` sends `transport.stop` on a fresh socket, then SIGTERM,
  then SIGKILL after 5 s (`:1097-1147`).

## 2. The client (`src/audio-engine/`)

- `engine-client-core.ts`: newline-delimited JSON-RPC 2.0 over TCP to 127.0.0.1 (`openSocket`), connect timeout 5 s. ONE
  socket per instance, single-flight connect, one shared reconnect after 1 s, retired instances never reconnect,
  `EngineClientCore.MAX_LIVE_SOCKETS=2` (S-211, `dropSocket`, `reconnectAfterDrop`). Engine notifications `event.<name>`
  become client events (`handleLine`); `QUIET_ENGINE_EVENTS` are never logged.
- `callMethod` (`EngineClientCore.callMethod`): default timeout 5000 ms → `RpcTimeoutError` / `errorCode: RPC_TIMEOUT`.
  **A timed-out mutation may still have applied: never re-issue it blindly.** Replay after a dropped socket: requests that were never sent are
  retried; requests that may have applied are retried only when the verb matches `^(get|list|is|has|ping|query)`
  (in `callMethod`), otherwise the caller gets "verify and re-issue". `MAX_RETRIES=2`. Typed `error.data.errorCode` passes
  through; JSON-RPC -32601 becomes `METHOD_NOT_FOUND` (`engineErrorResult`), which is how the app feature-detects a newer
  engine.
  `DEFERRED_UNTIL_STOP` → a `dormant-wake-deferral` event; `ENGINE_BUSY_PLUGIN_LOADING` → a throttled `pluginBusy` event
  except for `AUTO_RETRIED_ENGINE_METHODS` (stops and mix sets, `engine-busy.ts`). `callCoalescedRead` keeps one
  in-flight probe per method for 30 Hz pollers; `callMethodWithTimeout` for long operations.
  Liveness rides `system.ping`, which the engine answers on its reader thread even when its message thread is stalled.
- `engine-client.ts` (`export class EngineClient`) composes the class from ten mixins in `engine-mixins/` (transport,
  track, plugin, bus (`PanelBusMethods`), monitor (`MasterMonitorMethods`), scene-project-midi, audio, deck-clip-launcher,
  performance-render, arrangement; ~240 methods).
  **Grep the mixins** for a method; `src/main/tools/scene-operations.ts` is the canonical caller. `getSharedEngine()`
  is the singleton (mutex, `MAX_CONNECT_RETRIES = 5`, plugin scan after connect); `onSharedEngineEvent` listeners survive
  reconnects; `peekSharedEngine` / `isSharedEngineConnected` never connect; `setSharedEngineOverride`
  is the test hook. **Never keep an engine instance across calls**: the old instance is discarded on reconnect
  (S-240), so call `getSharedEngine()` per call (the arranger guard `no-captured-engine.test.ts` enforces it there;
  S-591C removed the long-lived legacy arrangement services and their `liveSharedEngine()` proxy).
- When an engine RPC is available, add its method to the [app engine mixins](../../../sas-app/src/audio-engine/engine-mixins/)
  and use `METHOD_NOT_FOUND` to feature-detect older binaries. Check callers, tests and docs. See the
  [architecture overview](../../../ARCHITECTURE.md) for the process and component boundaries.
- Render calls: `PerformanceDeckRenderOptions` (`engine-client.ts`: `cancelToken`, `trackIds`, `neutralizeVolume`,
  `neutralizePan`, `trimToCeiling`, `layerCut`, `passes`) and `PerformanceDeckRenderResult` (`RENDER_CANCELLED`,
  `RENDER_SANDBOX_SILENCED`, `RENDER_PREPARE_UNCONFIRMED`, `retryable`). `scene-render-activity.ts` counts in-flight scene
  renders (S-333) so Play can refuse without a lock.

## 3. The three busy refusals (know which gate answered)

| Code | Gate | Where |
|---|---|---|
| `FREEZE_IN_PROGRESS` | one busy state per freeze batch (S-255/D-104), 30 min cap | `src/main/services/freeze-operation-state.ts`; refused in `runDeckPlay`, arrangement play, loop-b queue, play tools |
| `TRANSITION_RENDER_IN_PROGRESS` | the general render lock (misnamed file), ten `RenderLockKind`s, background holders yield to the user | `src/main/services/transition-render-lock.ts:54-65`; refusal `ipc-handlers/deck.ts:82-95` |
| `RENDER_IN_PROGRESS` | an engine scene render is in flight (S-333 counter, and the engine's own reader-thread refusal) | `src/audio-engine/scene-render-activity.ts`, `engine-busy.ts:41-43` |

`runDeckPlay` (`src/main/ipc-handlers/deck.ts:63`) checks them in that order, then `prepareForPlayback` (skill `deck-playback`).

## 4. Boot order that matters (`src/main/index.ts`)

`app.whenReady` → log retention + renderer NDJSON logger → `AudioEngineManager.start()` (`:1575-1583`) → `createWindow()`:
`loadAllPlugins` (`:387`), `registerAllTools` (`:397`), the vestigial `ConnectionManager` (`:411`, still required by
`setupIPC` `:448`), render-lock wiring (`:523-560`), HTTP API :7655 (`:1213`), native MCP :19100
(`:1239`) → `EngineStateManager.initialize` (`:1609`) → `PlaybackRuleEngine.initialize` (`:1625`). No project opens at boot;
the renderer polls `binding:getState`.

## 5. Logs

| Log | Path | Notes |
|---|---|---|
| main process | `<userData>/logs/main.log` (+ `main.old.log` at 10 MB) | electron-log, `console.*` redirected (`src/main/logger.ts:16-31`); tags `[ProjectBinding]`, `[IPC]`, `[AudioEngine]`, `[EngineCalls]` |
| crash/session | `<userData>/logs/session-<ts>.log`, `latest.log` | `crash-logger.ts:52-55` |
| LLM | `<userData>/llm-logs/*.md` | prompts and replies |
| renderer | `<userData>/renderer-logs.ndjson` (10 MB × 4) | preload `'renderer-log'` → main (`index.ts:1530-1551`); one JSON per line `{src, level, ts, tag?, args}`; `logs_query` tool reads it |
| dev stdout | `output.log` only if you redirect `npm run electron:dev > output.log 2>&1` | not a product log |

Resolve `<userData>` through the app's [path helper](../../../sas-app/src/shared/paths.ts). Retention is 7 days
(`log-retention.ts`). Pretty-print NDJSON with `python3 -c 'import sys,json; [print(json.dumps(json.loads(l),indent=2)) for l in sys.stdin]'`.

## 6. Residue, not architecture

`ConnectionManager` ("bridge" = engine liveness ticks; its MCP, relay and project detection are disabled). The live native
MCP server is `mcp-server.ts`. Do not build on the residue; do not delete it without a brief.
