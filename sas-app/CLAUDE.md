# CLAUDE.md: sas-app (the Electron workstation)

See the [app contribution guide](CONTRIBUTING.md), [architecture overview](../ARCHITECTURE.md) and
[repository contributor guides](../CLAUDE.md#contributor-guides).

## Database query scoping (CRITICAL)

Every query on `tracks`, `audio_tracks`, `sample_tracks` MUST include `AND project_id = ?`. One SQLite DB holds every project
the user ever touched; `scene_id`, `transition_id`, `engine_track_id` repeat across projects. Only the `id` UUID primary key is
exempt. SELECT, UPDATE and DELETE alike. Get it from `this.projectId` (`PluginHostImpl`), `this.currentProject?.id`
(`ProjectBindingService`) or `projectBindingService.getCurrentProject()?.id` (IPC handlers). The music DB is the retired
engine's store: the app retires it at startup and never opens it (`src/music-engine/legacy-db-retirement.ts`), so
the rule binds the legacy store code and its tests.

## Test discipline

Run the relevant [synthetic source tests](../README.md#run-synthetic-tests) before and after a change. Run
applicable lint and type checks for the files you changed. Keep real profiles and live engines out of tests.
Prefer real in-memory SQLite with generated data for database tests. Avoid virtual mocks for installed modules.
Whole-project type checking requires generated SDK and Arranger declarations and the full development test
helpers. Native integration suites require a matching runtime and test fixtures.

## Agent-facing tools: one registry, three adapters

`/api/v1/actions` (HTTP :7655, the `sas` CLIs), `host.listAppTools` (chat plugin, in-process) and the native MCP server
(:19100) all wrap `ToolRegistry.listTools({ scope, includeDeferred })`; a tool registered once appears everywhere (guard
`src/main/__tests__/tool-surface-parity.test.ts`). `deferLoading: true` hides it from default listings (`tool_search` finds
it); promote sparingly. Coverage ledgers (`src/main/tools/tool-coverage-ledger.ts`, `plugin-host-coverage-ledger.ts`) fail
`npm test` on an unclassified IPC channel or host method. `fs_*` and `shell_exec` reach outside the app: every call passes
`requireConsent()` (`src/main/services/agent-consent.ts`) first; `shell_exec` spawns with `shell: false` and `string[]` args.

## Dual-input state

The UI (IPC) and agents (HTTP, MCP, chat) both mutate state through `ToolRegistry.execute()`. Typed `domain:event`s are the
primary UI reactivity channel; `mutations:tool-executed` + LoopWorkstation's debounced reload is the legacy fallback;
`readOnly` tools broadcast nothing. A mutation path that bypasses the registry must call `broadcastMutation()` itself.

## Native binaries are staged, not built, by this app

Run the [source build](../README.md) for the app and CLI. Native integration and package checks use staged binaries in
`resources/{sas-core,audio-tool,stem-splitter}/<arch>/`. For the audio tool or splitter, run the relevant
`npm run build:native[:tool|:stem-splitter]` command. Check staged resources in the producer workspace before packaging.
Core staging is separate. Never restage the engine core while an S&S engine is running.

## Track roles

The canonical list is `src/music-engine/constants/instrument-classification.ts` (`LLM_PROMPT_ROLES`, 21 plural tokens;
`LLM_PROMPT_ROLES_TUPLE` for `z.enum`; `InstrumentType`). Never hardcode another role list. Plugins call
`host.getValidRoles()`; the SDK ships none.

## Track identity

`display_name` is display only. Every engine operation uses `engine_track_id`, resolved through
`resolveTrackIdToEngineId()` (`src/main/ipc-handlers/track-id-cache.ts`). Engine ids are NOT stable across loads; the
stable key is `sasTrackId` (= the track's DB UUID, stamped on the engine track). Never match by name.

## Reference resolver

Natural-language targets ("the synth lead", "a disco kick") resolve ONLY through the prerequisites helpers
(`findTrackBySelector`, `findSceneBySelector`, `findFxBySelector`, `findSampleBySelector`, `findInstanceBySelector` in
`src/main/tools/lib/prerequisites.ts`) → `EntityResolver`. An ambiguous selector returns a `clarification` envelope, never
first-match-wins. The resolver is pure (no I/O).

## Deck playback rules

Two decks, ONE stereo output pair: `loop-a` plays the project's scenes, `loop-b` plays baked loops in the engine's
SimpleLoopPlayer; there is no cue/main split. Starting either deck stops and bus-mutes the other, inside
`prepareForPlayback()` (`src/main/services/playback-rule-engine.ts`) and nowhere else; loop-b stops with
`performanceDeckStopAndReset()`, never `deckStop()`; cloning a scene to loop-b mutes the original. `runDeckPlay`
(`src/main/ipc-handlers/deck.ts`) is the only play path and refuses with `FREEZE_IN_PROGRESS`, `TRANSITION_RENDER_IN_PROGRESS`
or `RENDER_IN_PROGRESS` before it calls the rule engine. The local arrangement row plays through the engine core's
arrangement transport (`src/main/services/core-arrangement-transport.ts`), not through the decks.

## The engine

The engine core `sas-core` is a separate process (JSON-RPC over TCP, 9998–10010), started by `AudioEngineManager`
([AudioEngineManager](src/main/services/audio-engine-manager.ts)). Use `getSharedEngine()`
(`src/audio-engine/engine-client.ts`; methods are mixins under `engine-mixins/`, grep them) per call: never keep an
instance across calls, because it is replaced on reconnect. `RPC_TIMEOUT` means "maybe applied": verify before
re-issuing. Feature-detect new RPCs via `METHOD_NOT_FOUND`. `src/main/tools/scene-operations.ts` is the canonical caller;
`src/main/tools/register-all-tools.ts` is the authoritative tool list.

## Plugin SDK

Every panel is a plugin; only Scenes and the arrangement row are hard-coupled. Panels live in sibling repos as
`file:` dependencies, registered in `src/plugins/index.ts` (drum, instrument, synth, bass, ensemble, arpeggiator, pad,
loops on by default; animate, mix-assets, stems, recorder, chat, text2voice and freesound opt-in). After editing a
sibling plugin's or the SDK's `src/`, run `npm run build` there (the app consumes `dist/`). Plugins reach the app only
through `PluginHost` (`assertOwned()`, per-plugin secrets, network capability gating, 16 tracks per plugin per scene); extend the
SDK, never open a back door. Panel order lives in `plugin_panel_order` (Migration 076), not `plugins.sort_order`.
Host compat gate: `PLUGIN_SDK_VERSION` in `src/shared/constants/sdk-version.ts`.

## Project files and binding

A project is a `.sasproject` package the engine core owns; its id is `core:<package path>`
(`src/shared/types/project-ref.ts`). `switchToProjectById` (`src/main/services/project-switch-service.ts`) is the ONE
open path: a core id opens through `openCoreProject` (`src/main/services/core-project-session.ts`); every legacy project
(a `.sas` zip, a legacy `.sasproj` or a legacy DB id) is refused with `LEGACY_REFUSED` (D-672, no converter ships).
"Binding" means the renderer's `binding:getState` poll. Orphaned DB rows are filtered from the UI and never auto-deleted.

## Transitions

A transition IS a scene (`loop_sections.scene_type='transition'`, Migration 073), authored in the target key, length ∈
`ALLOWED_SCENE_BARS = [2, 4, 8, 16]` like any scene (`ALLOWED_TRANSITION_BARS` in `transition-bars.ts` has no caller).
Chords are `"Root:type"` strings (`"C#:min"`): use `parseChordString`/`buildChordString` (`src/music-engine/song-schema.ts`)
and `CHORD_TYPES` (`src/music-engine/music-theory-constants.ts`). The general render lock
(`src/main/services/transition-render-lock.ts`, `withLock()`, released in `finally`) blocks every deck start with
`TRANSITION_RENDER_IN_PROGRESS`. Per-layer stems render via `engine.sceneRenderOnly(sceneId, { trackIds })`; the engine's
`trackIds` filter is load-bearing.

## Electron-builder packaging (check on every new main-process import)

The main process is tsc-compiled, not bundled; only `package.json` → `build.files` directories ship: `dist/main, renderer,
preload, audio-engine, music-engine, services, shared, utils, types, config, constants, plugins, cli`. An import from main
into another `src/` directory needs a `build.files` entry or release builds crash with `Cannot find module` (dev and jest
never notice).

## TypeScript

Explicit parameter and return types on every function; no `any` (use `unknown` + guards); no unchecked `as T`; row and
domain types live next to their users (shared ones under `src/shared/types`). Fix any errors in the type and
lint checks for your change.

## UI text colors and tokens

Follow [../docs/UI-STYLE-GUIDE.md](../docs/UI-STYLE-GUIDE.md) (skill `ui-style`) for every renderer, SDK, and panel component:
**White** (`text-sas-text`) for titles, user-authored content, prompts, and technical/numeric values; **Grey** (`text-sas-muted`)
for field labels, helper subtext, inactive tabs, and placeholders; **Brass** (`text-sas-brass` / `text-sas-accent`) for uppercase
section kickers (`✦`), interactive actions, active selection, and warnings; **Green / Arcane Jade** (`text-sas-jade`) strictly for
live, connected, currently-playing, and success states; **Danger Red** (`text-sas-danger`) for errors and destructive actions.
Invert solid Brass/Jade button fills to dark ink (`text-sas-bg`), and never introduce raw Tailwind `text-white`, `text-gray-*`,
`text-green-*`, `text-emerald-*`, `text-amber-*`, or `text-red-*` classes.

## Logs and native modules

Main process logs live at `<userData>/logs/main.log` (`output.log` only if you redirect
`electron:dev`). Renderer: `.../renderer-logs.ndjson` (one JSON per line; `logs_query` tool). better-sqlite3 13 is N-API:
its one prebuilt `prebuilds/<platform>-<arch>.node` loads in both Node (jest) and Electron, so `npm test`'s
`rebuild:jest` and `electron:dev`'s `rebuild:electron` no longer flip an ABI (they stay harmless). Node >= 22.14 is
required (the prebuild is Node-API 10; older Node crashes loading it). Jest maps `better-sqlite3` to
`src/test/jest/better-sqlite3.js` (every jest config) so fs-mocking suites still find the addon. A packaged app carries
only its own target's prebuild (`build.<mac|win|linux>.files`; the afterPack hook checks it).
Electron >= 42 does not download its binary at `npm install`: run `node scripts/ensure-electron.js` once after `npm ci`
(CI does) before anything that needs `node_modules/electron/dist` (`electron:dev`, core-proof, the smoke driver).
