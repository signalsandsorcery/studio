# Per-Panel Bus — Implementation Spec

**Status:** SHIPPED (SDK 2.38.0) — implemented as specced: panel master strip
in every generator panel + bus OUTPUT meter. This doc is kept as the
architecture reference (it is cited from the bus code and tests).
Revised 2026-07-01 after a full-code audit
(engine + app + persistence + loop-b reachability); the audit results are
baked in as §5 and the phase plan was restructured around them.
**Scope:** add a "panel master" (volume + mute + solo + a 3rd-party FX chain
applied to the *summed* output) to each plugin panel — drums, instruments,
synths. Implemented as a real **submix folder track** per
`(scene, panel)`.

This doc is self-contained: an implementing agent should be able to execute it
without the originating conversation. It records *why*, the *verified current
state* (with `file:line`), the *target architecture*, the *compatibility audit*
(§5 — the fragility list), an ordered phase plan, and the *test/verify* gates.

**Product framing:** S&S gets a track 75% of the way there; mastering and final
mixing happen after Export-to-Ableton in a real DAW. A per-panel bus fits that
philosophy — glue on a drum kit is a *composition-stage* decision (it changes
what you write and how the kit sits while arranging), while whole-mix
processing remains the DAW's job. Scene-master / project-master buses are
explicitly **out of scope**.

> **Amendment (2026-08-16) — the monitoring exception.** The line above still
> governs anything that reaches rendered audio. It does **not** govern the
> *listening* path: the **master monitor chain** (`MasterMonitorChain` /
> `MonitorChainDevice` in the engine, `masterMonitor.*` RPCs) hosts room
> correction and headphone virtualization (SoundID Reference, Realphones, VSX,
> NX) on the final output. That is a speakers-and-room decision, not a mix
> decision, and it has to live in the app because the app is what makes sound.
>
> It is **not** a project-master bus and cannot become one: it lives inside a
> device wrapper, downstream of the device sum, while every
> export path (`scene.renderOnly` → `Renderer::renderToFile`) writes to a file
> without opening the device. There is deliberately no per-slot "print this"
> flag. Guard: `sas-app/src/main/__tests__/master-monitor-render-isolation.test.ts`.

---

## 1. Motivation & the core constraint

In a traditional DAW you bus a whole drum kit through one shared processor
(glue compressor, bus reverb) so the kit reacts and sits together. Today every
S&S track routes straight to the output device — there is **no bus or master
processing anywhere** in the engine graph; scene/deck `FolderTrack`s are purely
organizational and sum nothing.

### The signal-processing truth (drives the whole design)

A bus compressor reacts to the **sum** of its inputs, so its effect on any one
track depends on what every other track is doing at that instant. For a
non-linear process `C`:

```
C(a + b)  ≠  C(a) + C(b)
```

Therefore **summed per-track stems can never reproduce a bus-compressed mix.**
This matters because the app renders tracks *individually* for **Export-to-
Ableton** (per-track WAV stems). A real bus and faithful per-track stems are
fundamentally in tension. Linear FX (gain, EQ, reverb, delay) *do* distribute
(`F(a+b)=F(a)+F(b)`); non-linear FX (compression, saturation, limiting — the
motivating use case) do not.

### Decisions (already made — do not re-litigate)

1. **Per-panel granularity.** Drums can be glued independently of keys.
   → a submix `FolderTrack` per `(scene, panel)`:
   `Deck → Scene → PanelBus → AudioTrack`.
2. **Ableton stems stay dry + a "bus recipe."** Stems are rendered clean (the
   engine renders bussed children dry automatically — see §4 fact 2); the bus
   (volume + FX names/state) is exported as **metadata** with an explicit
   `bakedIntoStems: false` marker. This is the pro stem-delivery model and
   matches how export already carries volume/pan as a recipe Ableton re-applies.
   v1 recipe is **informational** — the Ableton extension does not auto-build a
   group/return track from it (see §12).
3. **Full bus FX in v1** (not a mixer-only first phase). Loops/stems panels
   were deferred to a follow-up. **Loops got its bus in S-027 (2026-09-26,
   §21)**; stems (and the other audio panels) still have none.
4. **Inert when unused** *(added in revision)*. A project in which no panel has
   engaged a bus MUST produce a byte-identical engine graph and identical
   behavior to today. This is the primary anti-flakiness invariant and it gets
   its own regression test (§14). The lazily-created bus **is** the kill
   switch — no settings flag needed.

### Why this is robust, not fragile

The engine is built for this. A `FolderTrack` becomes a summing submix the
instant it holds a non-VCA/non-Text plugin, children automatically sum through its
chain (`createNodeForSubmixTrack`,
plugin chain over the sum at `:1584`), and the offline renderer's
`shouldRenderTrackInSubmix()` (used `:1602`) **already** renders an isolated child dry of its submix parent —
which *is* the "dry stems" contract. (All three claims re-verified against the
legacy engine's source, 2026-07-01.) The risk is concentrated where the
current **3-level `Deck→Scene→Track` hierarchy is assumed** — §5 enumerates
every such spot with a verdict, and §6 (Phase 0) removes them as a pure
refactor **before** any bus exists.

---

## 2. Verified current architecture (audited 2026-07-01; re-confirm only if designing against it)

### Engine (the legacy C++ engine over JSON-RPC/TCP; the core keeps the same model)

- A **scene is a `FolderTrack` — and it is ALREADY a submix**:
  `SceneManager::createScene` → `insertNewFolderTrack` (`SceneManager.cpp:34-49`);
  auto-assigned into a deck folder on create (`:54-55`). ⚠️ Discovered during
  Phase 0: the third argument createScene passes as `true` (commented
  "undoable") is actually **`asSubmix`**, and
  `insertNewFolderTrack` seeds default plugins either way
  (`addDefaultTrackPlugins(!asSubmix)` — submix →
  Volume&Pan + meter, non-submix → a VCA). Consequences:
  - `isSubmixFolder()` is TRUE for **every scene folder** — it can never be
    the bus discriminator by itself; always pair it with the `sasPanelBusId`
    marker or a structural (nested-under-scene) test.
  - Offline renders have ALWAYS summed a scene's leaves directly, bypassing
    the scene folder's own plugin chain (leaves render
    `shouldRenderTrackInSubmix`-dry). The Phase-0 render fix therefore sets
    bits for **descendant** submix folders only, never the scene folder
    itself, and only when the folder has at least one selected audible leaf.
  - Phase 1's `createPanelBus` can pass `asSubmix=true` to get the Volume&Pan
    master section seeded for free (do NOT also seed one manually); any
    folder deep-copy must CLEAR the fresh folder's seeded defaults before
    mirroring the source chain (else a stray VCA + doubled masters).
- **AudioTracks are true children** of the scene folder via `moveTrack`
  (`SceneManager.cpp:304-307`); scene membership is read two different ways —
  ancestor-walks (safe with nesting) in some places, **direct-parent checks
  (break with nesting)** in others. §5 lists which is which.
- Hierarchy is **Deck FolderTrack → Scene FolderTrack → AudioTrack**
  (`TrackManager.h:380-382`). `assignSceneToDeck` moves the scene folder into the
  deck folder (`DeckManager.cpp:597-599`).
- **Scene enumeration is name-based:** `getSceneList`
  (`SceneManager.cpp:207-228`) walks ALL FolderTracks and treats every folder
  whose name doesn't start with `"Deck: "` (`:213`) as a scene. It populates
  `SceneInfo.trackIds` via `getRoutedTracks` (`:514-527`), a **direct-parent**
  walk. `SceneManager` already has an (unused) `isSubmixTrack()` helper at
  `:510-512`.
- **The submix is native:** `FolderTrack::isSubmixFolder()` true once the
  folder holds any non-VCA/non-Text plugin;
  it supports **nested** submixes (`createNodeForSubmixTrack` recurses). `Track::isPartOfSubmix()`
  makes a child ignore its own device output
  once an ancestor is a submix.
- **`PluginManager` is AudioTrack-only:** `findTrackById` iterates
  `te::getAudioTracks(*m_edit)` only (`PluginManager.cpp:681-690`); `findPlugin`
  (`:692-711`) indexes within `track->pluginList`. **No path exists to put a
  plugin on a folder today.** Synth/FX both insert into the same `pluginList`
  (`loadPlugin` `:191-246`, `loadBuiltInPlugin` `:1008-1064`); `Volume & Pan` is
  forced last (`:227-246`, `:1049-1065`); VST3-over-AU name resolution at
  `:154-183`.
- **`getTrackList` is AudioTrack-only** (`TrackManager.cpp:265+`): iterates
  `te::getAudioTracks` with an itemID dedupe (the tree walk can list a track
  twice when reachable via multiple parents — a precedent comment about scene
  clones). Reports `parentId` = **direct** parent folder. FolderTracks never
  appear in the app-facing track list — a bus folder would be invisible here
  (good: shrinks the sync blast radius; see §5 app table).
- **Every AudioTrack is pinned to a device output:** `TrackManager::createTrack`
  → `output.setOutputToDeviceID(defaultWaveOut)` (`TrackManager.cpp:78-84`); deck
  routing re-pins members via `Deck::applyOutputRouting` (`Deck.cpp:167-211`),
  whose membership set comes from `repopulateTrackIds` (`Deck.cpp:255-263`) —
  an **ancestor-walk**, so bussed leaves still get re-pinned. App stable id
  stamped as `sasTrackId` (`TrackManager.cpp:67-74`).
- **Mute/solo is mute-based, deck-scoped:** `applyEffectiveMutes`
  (`TrackManager.cpp:489-529`), per-deck solo set `m_soloedTrackIdsByDeck`;
  user-mute vs solo-derived effective-mute kept separate. `getTrackList`'s solo
  field deliberately reads the tracked set, with a comment that the engine's own
  solo "doesn't work with nested hierarchies" — the model is already
  nesting-tolerant. `findDeckId` walks to the topmost folder
  (`TrackManager.cpp:411-423`).
- **Render entry:** `scene.renderOnly` RPC → `SceneRenderer::renderSceneToFile`.
  `findSceneTracks` (`SceneRenderer.cpp:721-747`) finds leaves by
  **ancestor-walk** (safe with nesting) but sets bits for **AudioTrack leaves
  only** — folders never get a bit (this is §4 fact 2). The `trackIds` per-layer
  filter (`:61-97`) narrows those bits. `createRenderParameters` (`:827-839`)
  sets `useMasterPlugins=false` (gates *master* plugins, not submix folders),
  `usePlugins=true`, RMS-normalize + peak-limit post-process. Unmute pass at
  `:256-286`.
- **Project persistence is the Edit ValueTree.** `projectSave` flushes every
  plugin's state to its ValueTree (`ProjectManager.cpp:22-29`, `:261-289`) and
  serializes the whole Edit to the `.sas` XML. `projectLoad` deep-copies the
  loaded tree back (`:216-224`) — **FolderTracks, their `pluginList`s, and any
  custom ValueTree properties all survive natively** — then rebuilds the graph
  (`:246-251`) and calls `resetNextItemID` (`:232-240`) because **EditItemIDs
  are NOT stable across reopen**. `sasTrackId` survives because it's a ValueTree
  property; the same mechanism works for a property stamped on a folder.
- **Raw 3rd-party VST3 state does NOT survive the ValueTree path.** Known
  corruption (Diva/Serum): the app stores raw state in `tracks.preset_state`
  and re-applies post-load via `setRawPluginState`
  (`sas-app/src/main/services/apply-plugin-state.ts`, replay at
  `engine-load.ts:1670-1712`; FX-toggle restore at `:1715-1732`). Any bus FX
  that is a 3rd-party VST3 needs the same discipline (§4 fact 4).

### App (`sas-app`, Electron)

- **Reflection IPC, no allowlist:** `ipc-plugin-host.ts:140-182`
  (`dispatchUserMethod` = `host[method](...args)`); async methods take the
  default branch automatically — **new host methods need no IPC/preload wiring**.
  Renderer proxy is one line per method (`renderer-plugin-host.ts:176-260`);
  `invoke` auto-forwards `this._activeSceneId` as the 4th arg (`:178`).
- **Panel↔tracks ownership** (derived, not a FK):
  `tracks WHERE scene_id=? AND (content_type=? OR content_type IS NULL) AND
  (plugin_id IS NULL OR plugin_id=?)` (`plugin-host-impl.ts:821-832`). Every
  per-track op gated by `assertOwned()`; `assertActiveScene()` alongside.
  **Adoption is 3-tier** (`adoptSceneTracks`): Tier 1 = `sasTrackId` (`:875`,
  hierarchy-agnostic), Tier 2 = stored `engine_track_id` still valid (`:896`,
  hierarchy-agnostic), Tier 3 = display-name fallback whose candidate pool is
  filtered by **direct parent == scene folder** (`:908-917`, filter at `:910` —
  breaks under a bus; §5). Tier 3 is slated for deletion by the in-flight
  track-identity overhaul ("Stage 3"); see §15 sequencing.
- **Loop-b is already render-path only.** `deck-load-service.ts:122` branches
  `deckId==='loop-b'` to render + `performanceDeckLoadScene` (`:283`) +
  SimpleLoopPlayer; there is no UI caller any more (the legacy PerformanceStack
  UI was retired 2026-09-27). The clone branch (`:419-666`,
  `engine.cloneSceneToDeck` at `:481`) is reachable **only** via the
  `deck_load_scene` agent/CLI tool with `deck='loop-a'`
  (`deck-load-tools.ts:29-112`). `cloneTransitionToDeck` has **no app-side
  caller** since the legacy transition teardown (commit `8c8b2a50`, 2026-06-23).
- **Engine↔DB reconciliation runs every 30s.** Ghost-track auto-heal
  (`track-reconciliation-service.ts`, `DEFAULT_HEAL_INTERVAL_MS = 30_000`,
  driver `:543`) scans engine tracks vs DB rows and auto-surfaces stable ghosts
  (stability gate `:453`). A ghost's scene is attributed by **direct**
  `parentId → known scene folder` lookup (`:198`) — breaks under a bus; §5.
- **`setTrackInstrument` model** (the VST-load pattern to mirror):
  `plugin-host-impl.ts:2049-2195` — remove current → `engine.loadPlugin(trackId,
  pluginId, 0)` → persist `tracks.instrument_plugin_id/instrument_name` →
  `scheduleProjectSave` → record recents. `getAvailableInstruments` in
  `plugin-host-mixins/instrument.ts:108`.
- **FX scan:** `plugin-scan-cache.ts:100-108` filters `isSynth===true` into
  `instruments`, keeps FX (`isSynth===false`) in `allPlugins`. **No FX accessor
  exists yet.**
- **Per-track FX today:** (A) category toggles (`plugin-host-mixins/fx.ts:20-73`)
  — the only GUI FX path; (B) arbitrary-VST rack `fx_load_plugin` →
  `engine.loadPlugin(trackId, pluginId, index)` (`fx-rack-tools.ts:270`) — agent/
  CLI only, no UI. Bus FX picker is new GUI surface; model on the **instrument**
  picker, not the category toggles.
- **Per-track volume:** SDK `VolumeSlider` → `host.setTrackVolume(trackId,
  volumeDb)` (instant); `setTrackVolumeAutomation` for crossfade/fade curves.
  Note: automation curves are NOT engine-persisted (fades re-apply on reopen,
  `SynthGeneratorPanel.tsx:1833-1847`), but a Volume&Pan plugin's **static**
  slider position IS plugin state and persists in the `.sas`.
- **Persistence precedent — `panelTrackOrder`:** scene-scoped `plugin_data`
  (migration 045: `plugin_data(plugin_id, project_id, scope, scope_id, key,
  value)`), keyed by the owning plugin. Constant `plugin-host-impl.ts:78`; write
  `:770-773`; read `:740-757`. Plugin-facing API `getSceneData/setSceneData`
  (`plugin-host-mixins/scoped-data.ts:26-54`). **Scene duplicate already copies
  all scene-scoped `plugin_data` rows verbatim to the new scene's scope_id**
  (`scene-service.ts:464-491`) — a `panelBus` blob rides along for free.
- **Panels** (sibling submodule repos; `sas-app/src/plugins/builtin/` is empty in
  source, built to `dist`): `sas-synth-plugin/SynthGeneratorPanel.tsx` (richest),
  `sas-instrument-plugin/InstrumentGeneratorPanel.tsx`,
  `sas-drum-plugin/DrumGeneratorPanel.tsx`. Render SDK `<TrackRow>` per track;
  instrument-picker wiring at `SynthGeneratorPanel.tsx:1628-1741`; cross-panel
  solo dimming via `useAnySolo` hook. **No panel-level UI today.**
- **SDK** (`sas-plugin-sdk`): `TrackDrawer.tsx` "Pick" tab is the VST picker
  (search box + descriptor grid + native-editor stage, `:401-482`); `VolumeSlider`
  exported `index.ts:247`; version `sdk-version.ts` (currently `2.33.0`). Host
  interface in `src/types/plugin-sdk.types.ts` — **duplicated** in
  `sas-app/src/shared/types/plugin-sdk.types.ts` (keep in sync). SDK component
  tests live in the **app** at `sas-app/src/plugins/sdk/__tests__/`.
- **Ableton export:** `ableton-export-service.ts` — `buildOneScene` (`:219-354`)
  renders per-track stems pan-neutral + −20 dB RMS via `LayerRenderService`
  (`:383-391`); `readMix` reads live volume/pan **read-only** into `entry.mix`
  metadata (`:318`, `:408-413`). Types in `ableton-export.types.ts:53-106`.
- **Two different files share the `.sasproj` name** (corrected 2026-09-26,
  S-027). The engine EDIT file `<userData>/projects/<id>.sasproj` is the engine's Edit
  XML: it carries every folder (bus folders included), their chains, every FX
  state and the `sasPanelBusId` marker, so a reopen ADOPTS the bus. The
  portable ARCHIVE (a zip `.sasproj`, `docs/sasproj-format.md`) does NOT carry
  an edit file: import reconstructs the engine from `project-data.json` DB
  rows, so a bus CANNOT be restored from it; only the DB-side blob can rebuild
  it (§9, the REBUILD leg).

---

## 3. Target architecture

```
Deck FolderTrack
└─ Scene FolderTrack
   ├─ PanelBus FolderTrack  (drums)   ← submix: [glue comp] → [Volume&Pan master]
   │  ├─ AudioTrack (kick)
   │  ├─ AudioTrack (snare)
   │  └─ AudioTrack (hats)
   └─ AudioTrack (bass)               ← un-bussed panels stay flat, unchanged
```

- PanelBus folder is created when a panel **auto-engages** — i.e. on the first
  `getPanelBusState` for a scene where the panel owns tracks — or on any
  earlier explicit mutation. *(Changed in revision: originally lazy-on-first-
  mutation only. The strip renders in every panel regardless, so a disengaged
  bus meant a meter that could never move and a panel that read as broken. See
  §7.2 auto-engage.)*
- Stamped with `sasPanelBusId` + `sasPanelGeneratorType` ValueTree properties
  (mirror `sasTrackId`) so it **survives save/reload natively** and is
  resolvable without app state (§4 fact 3).
- Bus id is **host-derived**: `bus:${pluginId}:${sceneId}` (sceneId = DB UUID) —
  never client-supplied. This is the bus analogue of `assertOwned()`; a panel
  cannot address another panel's bus.

### Sources-of-truth contract (the durability rules — do not blur)

| Aspect | Source of truth | Mechanism |
|---|---|---|
| Bus existence + FX chain structure + built-in FX state | **`.sas` edit file** | Native ValueTree persistence; app *adopts* by `sasPanelBusId` marker on load |
| Raw 3rd-party VST3 FX state | **`panelBus` blob** (plugin_data) | Re-applied post-load via `setRawPluginState` (mirrors `apply-plugin-state.ts`) |
| Mixer values (bus volume / muted / soloed) | **`panelBus` blob** | Re-applied on adopt (cheap, deterministic; UI writes blob synchronously) |
| `.sasproj` import / deleted-folder recovery | **`panelBus` blob** | Full rebuild fallback (the only case where the chain is reconstructed from blob) |
| Export recipe | **`panelBus` blob** | Read-only snapshot; refreshed from engine on every save |

The blob is refreshed FROM the engine after every bus mutation and on
`scheduleProjectSave` — it never blind-overwrites a live chain. This kills the
failure mode where a user tweaks a bus compressor in its native editor, the
tweak persists in the `.sas`, and a stale blob replay clobbers it on reopen.

---

## 4. Four load-bearing engine facts (verified — design depends on them)

1. **Submix folders have no settable output.** `FolderTrack::getOutput()`
   returns its *first child audio track's*
   output (`getTrackOutput`). So we do
   **not** route the folder — we keep children pinned to the deck device and the
   folder inherits it. The existing per-track re-pin (`Deck::applyOutputRouting`
   over the ancestor-walked `repopulateTrackIds` set) is therefore **required,
   not a bug.** In live playback, `createNodeForTrack` returns `{}` for submix
   children, so children are never
   double-output; only the submix node emits.

2. **Offline full-mix render needs a `findSceneTracks` fix.** `findSceneTracks`
   finds leaves via ancestor-walk (nesting-safe) but sets bits for AudioTrack
   leaves only. With only leaves in `allowedTracks`,
   `shouldRenderTrackInSubmix` returns **true** and each leaf renders **dry** —
   the bus FX is **silently dropped from the loop-b bounce and scene mastering.**
   **Fix:** in `findSceneTracks`, also set the bit for every `isSubmixFolder()`
   folder in the scene subtree. Then `addImplicitSubmixChildTracks`
   sees the bus in `allowedTracks`,
   each leaf `isAChildOf` an allowed track → `shouldRenderTrackInSubmix` false →
   leaves are summed *through* the bus node, FX applied exactly once. The
   per-track stem path (`trackIds:[leaf]`) drops the folder bit naturally → dry
   stems for Ableton, for free. **This is the single most load-bearing change;
   write its test first (red→green).**

3. **The `.sas` edit file persists the bus natively; itemIDs don't.** The whole
   Edit ValueTree round-trips through save/load (`ProjectManager.cpp:216-224`,
   `:261-289`) — folder, plugin chain, plugin states, custom properties — but
   EditItemIDs are unstable (`resetNextItemID`, `:232-240`). Identity therefore
   lives in the stamped `sasPanelBusId` property (exactly the `sasTrackId`
   pattern), and reopen is an **adopt-by-marker**, not a rebuild (§9). The only
   rebuild path is `.sasproj` import (no edit file) or a missing folder.

4. **Raw 3rd-party VST3 state must be re-applied post-load.** The engine's
   ValueTree path corrupts raw VST3 patches (the Diva/Serum lesson;
   `apply-plugin-state.ts`, replay at `engine-load.ts:1670-1712`). Bus FX are
   *likely* 3rd-party compressors — the blob stores `rawState` per FX entry and
   `ensurePanelBus` re-applies it after adopt, mirroring the per-track pattern.
   Built-in FX skip this (their ValueTree state survives natively).

---

## 5. Compatibility audit — the fragility list (verified 2026-07-01)

Every site that assumes the 3-level hierarchy, with a verdict. **Phase 0 (§6)
fixes every BREAKS/NEEDS-CHANGE row as a behavior-preserving refactor before
any bus exists.** Re-run this audit only if the code has drifted.

### Engine (`sas-audio-engine/src`)

| # | Site | Verdict | Why |
|---|---|---|---|
| E1 | `SceneManager::getRoutedTracks` (`SceneManager.cpp:514-527`; feeds `SceneInfo.trackIds` in `scene.list` `:223` + `scene.info` `:243`) | **BREAKS** | Direct-parent walk — bussed tracks vanish from scene track lists; app consumers read "scene has no tracks" (export tools, play workflows, has-tracks gates) |
| E2 | `SceneManager::getSceneList` (`:207-228`, name filter `:213`) | **BREAKS (phantom scene)** | Every folder not named `"Deck: …"` is reported as a scene → a PanelBus folder appears in `scene.list`. ~20 app consumers, incl. **EntityResolver scene candidates** (`prerequisites.ts:490` — "did you mean" would offer the bus as a scene), `engine-load.ts:279/:923/:1007/:1235`, `project-switch-service.ts:477/:508`, deck handlers, export + play tools |
| E3 | `SceneManager::duplicateScene` (`:663-685`, flat loop `:664`) | **BREAKS** | Copies only direct AudioTrack children — a nested bus folder AND every track under it are silently dropped from the duplicate |
| E4 | `DeckManager::cloneSceneToDeck` (`:652-924`, flat match `:756`; also does NOT remap EditItemIDs) | **BREAKS (live for loop-a only)** | Reachable solely via the `deck_load_scene` tool with `deck='loop-a'` (`deck-load-tools.ts:29-112` → `deck-load-service.ts:481`). Loop-b never hits it (render path, `deck-load-service.ts:122`) |
| E5 | `DeckManager::cloneTransitionToDeck` (`:986-1250`, flat match `:1087`) | **DEAD app-side** | No caller since commit `8c8b2a50` (legacy transition teardown). Out of scope; candidate for deletion |
| E6 | `SceneRenderer::findSceneTracks` (`:721-747`) | SAFE for leaf-finding / **NEEDS-CHANGE for folders** | Ancestor-walk finds bussed leaves fine; folders never get a render bit → §4 fact 2 fix |
| E7 | `TrackManager::findDeckId` (`:411-423`) | SAFE | Walks to topmost folder; depth-agnostic |
| E8 | `Deck::repopulateTrackIds` (`Deck.cpp:255-263`) + `applyOutputRouting` (`:167-211`) | SAFE | Ancestor-walk membership; bussed leaves still re-pinned to the deck device |
| E9 | `DeckManager::assignSceneToDeck` child walk (`:614-632`) | SAFE | Ancestor-walk |
| E10 | `PluginManager::findTrackById` (`:681-690`) | SAFE (extended in §7) | `getAudioTracks`-only; folder resolution is added, not changed |
| E11 | `TrackManager::getTrackList` (`:265+`) | SAFE | AudioTracks only + itemID dedupe; bus folders never enter the app-facing list. Reports direct `parentId` (see A4/A5 for consumers) |
| E12 | `MeterManager` / `ClipLauncherAdapter::getTracksForDeck` (`:945-955`) / `SimpleLoopPlayer` / `IPCServer` handlers | SAFE | `getAudioTracks`-only, ancestor-walks, or WAV playback; no tree assumptions of their own |
| E13 | `SceneManager::deleteScene` | SAFE | Removing the scene folder removes its ValueTree subtree (bus + children go with it); prune solo sets in §7 anyway |

### App (`sas-app/src`)

| # | Site | Verdict | Why |
|---|---|---|---|
| A1 | `engine-load.ts:1497-1507` (create) + `:1572-1595` (`addTrackToScene`) | **NEEDS-CHANGE** | Load-time track create/reparent targets the scene folder directly; bussed panels must parent under the bus (route via `panelBus.routeTrack` after create/adopt) |
| A2 | `adoptSceneTracks` Tier-3 name-fallback pool (`plugin-host-impl.ts:908-917`, filter `:910` `t.parentId === sceneFolderEngineId`) | **NEEDS-CHANGE** (or moot) | Pool is empty for bussed tracks → stale-id recovery fails. Tier 1 (`sasTrackId`) and Tier 2 are hierarchy-agnostic. Track-identity "Stage 3" plans to delete Tier 3 entirely — land that first (§15) or make the filter membership-aware |
| A3 | Ghost auto-heal scene attribution (`track-reconciliation-service.ts:198` `sceneFolders.get(t.parentId)`) | **NEEDS-CHANGE** | A bussed ghost's `parentId` is the bus, not a scene folder → never scene-mapped → never auto-healed (silent degradation of the 30s heal, `:543`); resolve via ancestor chain or bus→scene map |
| A4 | `prerequisite-graph.ts:152-167` (`sceneId: t.parentId`) | **NEEDS-CHANGE** | Agent envelopes would report the bus folder id as the track's sceneId |
| A5 | `bridge-interface.ts:42` `TrackInfo.parentId` (+ no `type`/`isFolder` field) | **NEEDS-CHANGE (defensive)** | `parentId` stops meaning "scene folder". Add `busId?`/scene-resolved field or a folder type marker for any new list surfaces (`panelBus.list`) |
| A6 | `engine-track-match.ts` / `track-id-cache.ts` / project-switch GUID resync | SAFE | Pure `sasTrackId`/engine-id matching; negative cache already tags non-track ids |
| A7 | Scene duplicate app side (`scene-service.ts:464-491`) | SAFE (+ §7 restamp) | Already copies scene-scoped `plugin_data` verbatim → blob rides along. Engine-side E3 fix + marker restamp still required |
| A8 | Layer/Ableton stem render (`layer-render-service.ts`, `ableton-export-service.ts:219-354`) | SAFE | Renders by explicit leaf `trackIds` → dry stems by §4 fact 2, no tree walk |
| A9 | Meters (`host-services.ts` `getAllTrackLevels` + owner filter), `listSceneFamilyTracks` (DB-scoped), `root-track-guard.ts` (`!parentId`) | SAFE | ID- or DB-scoped; a bussed track still has *a* parent |

---

## 6. Phase 0 — Hierarchy hardening (pure refactor; **mergeable to main alone, before any bus exists**)

> **STATUS: IMPLEMENTED** on branch `panel-bus-and-chat` (2026-07-01). What
> landed: `src/TrackHierarchy.h` (shared ancestor-walk helpers),
> `getRoutedTracks` ancestor walk, `getSceneList` marker + structural
> exclusion, recursive `duplicateScene` (folder deep-copy clears seeded
> defaults then mirrors the source chain), `sceneContainsNestedFolder` +
> `deck.cloneScene` RPC gate (`BUSSED_SCENE_CLONE_UNSUPPORTED`) with
> deck-load-service/-tools remediation mapping, `findSceneTracks`
> descendant-submix bits (additive over audible leaves only) + nested-folder
> unmute/restore in renders, ghost-heal `buildSceneMembership`, prereq-graph
> membership-first sceneId, Tier-3 adoption pool membership union,
> `TrackInfo.parentId` doc-hardening. Tests:
> `tests/integration/test_hierarchy_integration.cpp` (5 cases) + app suites
> (`track-reconciliation-service.test.ts`, `prerequisite-graph-state.test.ts`,
> `plugin-host-db-integration.test.ts`).

Every fix below is a **no-op today** (no nested folders exist under scenes),
which is exactly why it lands first: it's fully verifiable against the current
green suites, and any regression it causes surfaces NOW in well-tested features
(scene dup, ghost heal, scene lists) rather than entangled with new bus code.
This de-risks the feature more than anything else in the plan.

**Baseline first** (top-level Test Discipline): engine `ctest` + app
`npm test` / `tsc` / `eslint` green before starting.

Engine (`sas-audio-engine`):
1. **One membership helper.** `bool isTrackInScene(te::Track*, te::FolderTrack* scene)`
   (ancestor-walk — the `findSceneTracks` pattern) + a
   `collectSceneAudioTracks(scene)` enumerator. Replace the direct-parent walks
   in `getRoutedTracks` (E1) and `duplicateScene` (E3) with it.
2. **Scene enumeration by exclusion marker** (E2): `getSceneList` skips any
   folder carrying `sasPanelBusId` (belt: also skip `isSubmixFolder()` folders
   nested under another scene). Keep the `"Deck: "` name filter for decks.
3. **Recursive `duplicateScene`** (E3): deep-copy child FolderTracks (folder +
   `pluginList`) with `EditItemID::remapIDs` (pattern `SceneManager.cpp:603-624`),
   preserving child order. Restamp `sasPanelBusId` on the copy is app-driven
   (§9 — the app knows the new derived bus id; the engine just exposes a
   `panelBus.restamp`/property-set path, mirroring how scene-dup already
   restamps fresh `sasTrackId`s via clone-stamp pairs, `scene-service.ts:461`).
4. **Gate `cloneSceneToDeck` on bussed scenes** (E4): if the source scene
   subtree contains a submix folder, return a structured error
   (`code: 'BUSSED_SCENE_CLONE_UNSUPPORTED'`) instead of a silent flat clone.
   The only caller is the loop-a `deck_load_scene` tool, which maps it to a
   `mkRemediation('unsupported_value', …)` envelope suggesting scene playback /
   render instead. (Recursive clone with id-remap is a follow-up if the loop-a
   clone path ever grows a UI.) Leave E5 (`cloneTransitionToDeck`) untouched or
   delete it — it has no callers.
5. **`findSceneTracks` folder bits** (E6 / §4 fact 2) — include
   `isSubmixFolder()` folders of the scene subtree in `tracksToDo`, and unmute
   them in the render unmute pass (`SceneRenderer.cpp:256-286`). Inert today
   (no submix folders exist), load-bearing tomorrow. **Write the dry-stem vs
   full-mix contract test first** — it passes trivially pre-bus and becomes the
   §4-fact-2 guard once Phase 1 lands.

App (`sas-app`):
6. **Ghost heal scene attribution** (A3): resolve a ghost's scene by walking
   `parentId` chains across the track list + scene folder set (or: treat a
   parent that is not a known scene/deck folder as "resolve via its parent").
7. **Prereq-graph sceneId** (A4): same ancestor resolution before stamping
   `sceneId` into agent envelopes.
8. **`TrackInfo` typing** (A5): add optional `busId?: string` (populated later
   by Phase 1's list surfaces); document that `parentId` is the *direct* parent
   and must not be treated as "the scene".
9. **Tier-3 adoption pool** (A2): if track-identity Stage 3 (fallback deletion)
   has landed, nothing to do; otherwise change the `:910` filter to
   membership-aware (scene subtree, not direct parent).

Tests for Phase 0 (§14 group 0) + full suites green + native engine rebuild, staging and resource verification in the producer workspace. **This phase can
merge and ship on its own.**

---

## 7. Phase 1 — Engine: the submix bus (`sas-audio-engine`)

> **STATUS: IMPLEMENTED** on branch `panel-bus-and-chat` (2026-07-01). What
> landed: `SceneManager` panel-bus lifecycle (`createPanelBus` — asSubmix=true
> so the V&P master section is seeded for free / `destroyPanelBus` (reparents
> children) / `listPanelBuses` / `findPanelBusByMarker` / route+unroute
> (idempotent, GUARD-4-safe) / `restampPanelBus` (marker-carrying folders
> only) / `setPanelBusVolume`+`Mute`); `PluginManager::findTrackOrBusById`
> (marker-gated) behind `findPlugin`, so the ENTIRE indexed plugin surface —
> including `plugin.setRawState` for §4-fact-4 raw VST3 — works on buses via
> the generic `plugin.*` RPCs too; instrument rejection (external
> `isInstrument` + built-in `4osc`/`sampler`); new `movePlugin` (V&P pinned
> last); `TrackManager::setBusSolo`/`removeBusFromSoloSets` with
> `m_soloedBusIdsByDeck` expanded to leaves at apply time inside
> `applyEffectiveMutes`; the full `panelBus.*` RPC surface in new
> `IPCServer_PanelBusMethods.cpp` (single `panelBusChanged` broadcast).
> Tests: `tests/integration/test_panel_bus_integration.cpp` (6 cases incl.
> the §4-fact-2 dry-stem-vs-full-mix render contract and the marker/chain/
> fader save→load round-trip). Binary rebuilt + staged.

### 7.1 Markers + folder-aware plugin resolver
- Stamp `sasPanelBusId` / `sasPanelGeneratorType` on the bus folder ValueTree
  (pattern `TrackManager.cpp:67-74`). These serialize with the project (§4
  fact 3).
- Add `te::Track* findTrackOrBusById(const std::string&)` — check
  `getAudioTracks`, then FolderTracks **carrying a `sasPanelBusId` marker
  only** (do NOT generalize plugin ops to arbitrary folders — smallest possible
  new surface). Refactor `PluginManager::findPlugin` to take `Track*`. Every
  existing plugin op (`loadPlugin`/`removePlugin`/`get/setPluginState`/
  `setPluginEnabled`/`set/getPluginParameter`/`listPluginParameters`) then works
  on a bus with no per-method rewrite — only the resolver changes.
- Keep "Volume&Pan last". **Reject synth/instrument plugins on a bus**
  (validate `!isSynth` for folder targets).

### 7.2 Bus lifecycle (`SceneManager`)
- `createPanelBus(sceneId, generatorType, panelBusId)`: insert a `FolderTrack`
  under the scene (mirror `SceneManager.cpp:36-40`), **seed a `VolumeAndPanPlugin`
  immediately** (so it is a submix and has a master fader from creation —
  `getVolumePlugin()` only finds, never creates), stamp markers, reparent the
  panel's tracks via `moveTrack` (pattern `:304-307`; itemIDs preserved).
- `destroyPanelBus`: reparent children back under the scene, delete the folder.
- **No auto-reap.** *(Changed in revision — the original "reap empty buses on
  last-track-leave" fights `ensurePanelBus`, which would rebuild from the blob
  on the next pass → reap/rebuild loop; and deleting a user's FX chain because
  they cleared the kit's tracks is surprising.)* Lifecycle rule: **the bus
  exists iff the panel's blob says engaged.** Destroy happens only via explicit
  user disengage (which also deletes the blob) or scene delete (subtree removal,
  E13). On scene delete + destroy, prune bus leaf ids from solo sets.
- **Auto-engage** *(added in revision — the "dead bus meter" fix).*
  `getPanelBusState` engages when there is no blob AND the panel owns tracks in
  the scene. The ownership gate is what keeps the graph honest: a panel with
  nothing in the scene stays fully inert (no blob, no engine traffic, no folder
  track), and `panelBusAssertScene` confines engagement to the active scene, so
  buses only appear for scenes the user actually opens. An auto-engaged bus is
  neutral — 0 dB, unmuted, unsoloed, no FX — so renders stay bit-identical
  until the user actually uses it.
  Because auto-engage would otherwise resurrect a bus on the very next read,
  `disengagePanelBus` writes a durable opt-out under the separate
  `panelBusDisengaged` scene key (kept out of the blob so "blob present" stays
  exactly equivalent to "engaged"). Any explicit engage clears it.
- **Track routing into the bus is app-driven** *(changed in revision)*: the
  engine cannot know which panel a new track belongs to, so there is no
  `scene.addTrack` branch. The host calls `panelBus.routeTrack` after
  `createTrack`/adopt (§9); `engine-load.ts` does the same on the load path (A1).

### 7.3 Render fix
Already landed as Phase 0 item 5 (inert until now). Verify the §4-fact-2
contract test flips from trivially-green to meaningfully-green once a bus with
FX exists (test group 1).

### 7.4 Mute / solo (reuse the deck-scoped model)
- Bus mute → `FolderTrack::setMute` (submix node wrapped in a `TrackMutingNode`).
- Panel solo → **store the bus id, derive leaves at apply time** *(changed in
  revision — storing leaf ids goes stale when tracks join/leave the bus)*: new
  `m_soloedBusIdsByDeck[deckId]`; `applyEffectiveMutes()` expands each soloed
  bus to its current leaf set (via the Phase-0 membership helper) and unions it
  with `m_soloedTrackIdsByDeck` before computing effective mutes. Composition
  with track-solo / scene-mute falls out of the existing rules; panel solo is
  deck-scoped (consistent with track solo).

### 7.5 New JSON-RPC methods (register in `IPCServer.cpp`, mirror `:783`; `broadcastEvent` on success)
```
panelBus.create   { sceneId, generatorType, panelBusId }        -> { panelBusId, engineFolderId }
panelBus.destroy  { panelBusId }                                -> { success }
panelBus.list     { sceneId }                                   -> [{ panelBusId, engineFolderId, generatorType, trackIds[] }]
panelBus.routeTrack { panelBusId, trackId }                     -> { success }
panelBus.unrouteTrack { panelBusId, trackId }                   -> { success }   // back under the scene
panelBus.restamp  { engineFolderId, panelBusId }                -> { success }   // scene-dup marker fix (§6.3)
panelBus.loadFx   { panelBusId, pluginId, index? }              -> { index }
panelBus.removeFx { panelBusId, pluginIndex }                   -> { success }
panelBus.reorderFx{ panelBusId, fromIndex, toIndex }            -> { success }   // keep Volume&Pan last
panelBus.setFxEnabled { panelBusId, pluginIndex, enabled }      -> { success }
panelBus.setFxParam   { panelBusId, pluginIndex, paramIndex, value } -> { success }
panelBus.setFxState   { panelBusId, pluginIndex, state }        -> { state }     // base64; raw-aware (§4 fact 4)
panelBus.getFxState   { panelBusId, pluginIndex }               -> { state }
panelBus.listFx   { panelBusId }                                -> PluginInfo[]
panelBus.showFxEditor { panelBusId, pluginIndex }               -> { success }
panelBus.setVolume{ panelBusId, volumeDb }                      -> { success }   // clamp like TrackManager::setTrackVolume :592
panelBus.setMute  { panelBusId, muted }                         -> { success }
panelBus.setSolo  { panelBusId, solo }                          -> { success }
```
`panelBus.*` methods resolve the bus **by marker within the scene subtree**,
never by raw engine folder id from a client (except `restamp`, which the
scene-dup flow drives with the freshly cloned folder's id).

### 7.6 Rebuild + stage (mandatory)
Rebuild and stage the native engine in the producer workspace, then run its resource verification.

---

## 8. Phase 2 — Engine TS wrappers + FX discovery (`sas-app`)

> **STATUS: IMPLEMENTED** (2026-07-02). `engine-mixins/bus.ts`
> (`PanelBusMethods`, 18 pass-throughs), `PanelBusInfo` + panel-bus method
> signatures in `bridge-interface.ts`, `PanelBusMethods` added to the
> `EngineClient` composition chain, `plugin-scan-cache` `getAvailableFx()`
> + `getFxByPluginId()` (+ tests).

- New `src/audio-engine/engine-mixins/bus.ts`: one method per `panelBus.*` RPC,
  each `this.callMethod<T>('panelBus.<op>', params)` (pattern
  `engine-mixins/plugin.ts:28-52`). Add signatures to `bridge-interface.ts` (near
  `:315-363`). Emit a `trackStateChanged`-style event after mutating if the UI
  needs reactive refresh.
- `plugin-scan-cache.ts`: add an FX cache + `getAvailableFx()`
  (filter `isSynth===false`) + `getFxByPluginId()`, populated alongside the
  instrument filter at `:100-108`.

---

## 9. Phase 3 — Host methods + persistence + reload survival (`sas-app`)

> **STATUS: IMPLEMENTED** (2026-07-02). `plugin-host-mixins/bus.ts`
> (PanelBusMethods host mixin: getAvailableFx / getPanelBusState /
> setPanelBusVolume-Mute-Solo / loadPanelBusFx / removePanelBusFx /
> setPanelBusFxEnabled / showPanelBusFxEditor / disengagePanelBus +
> adopt-first `ensurePanelBus`), `PanelBusBlob` persistence (scene-scoped
> `plugin_data`, key `panelBus`), `PanelBusState`/`PanelBusFxEntry` + optional
> host methods in the APP copy of `plugin-sdk.types.ts` (SDK copy syncs in
> Phase 4), renderer proxies, scene-duplicate marker restamp
> (`restampedPanelBusId` + post-commit pass in `duplicateSceneWithEngine`).
> Tests: `plugin-host-bus.test.ts` (11 cases — inert-when-unused,
> adopt-not-replay, rebuild fallback, routing, scoping, disengage, restamp).
> Two deliberate deviations, both recorded here: (1) ensure-triggers are
> RENDERER-driven (getPanelBusState in loadTracks + every mutation) instead
> of hooks in core adoption code — same coverage, no core edits; the A1
> engine-load branch is therefore unnecessary (route-unrouted in
> `ensurePanelBus` covers load). (2) The Phase-7 "shared bus service"
> extraction happens when the second consumer (agent tools) exists; the
> logic currently lives in the host mixin. (3) rawState blob refresh happens
> on every blob-fx refresh (panel loads + mutations) rather than a
> scheduleProjectSave hook — same capture guarantee for `.sasproj`/recipe,
> without hooking the global save path.

New `src/main/services/plugin-host-mixins/bus.ts` (shape of `fx.ts:17-75`), wired
into the `PluginHostImpl` composition. All ops scoped to `(this.pluginId,
this.activeSceneId)`; validate `sceneId === activeScene` via `assertActiveScene()`.
**Factor the bus logic into a shared service** the mixin AND the Phase-7 tools
both call, so UI and agent never diverge.

**Persistence blob** (scene-scoped `plugin_data`, exact `panelTrackOrder` pattern;
no migration; copied on scene-dup for free per A7):
```ts
const PANEL_BUS_KEY = 'panelBus';
type PanelBusBlob = {
  version: 1;
  engaged: true;                       // blob presence == bus engaged (§7.2)
  volume: number; muted: boolean; soloed: boolean;
  fx: Array<{
    pluginId: string; name: string; enabled: boolean;
    rawState?: string;                 // ONLY for raw 3rd-party VST3 (§4 fact 4)
  }>;
};
// read:  this.dataService.get('scene', sceneId, PANEL_BUS_KEY)   // cf. :740-757
// write: this.dataService.set('scene', sceneId, PANEL_BUS_KEY, blob) // cf. :770-773
```
The blob contains **no engine ids** (they're unstable, §4 fact 3) — identity is
always re-derived (`bus:${pluginId}:${sceneId}`).

**Methods:** `getAvailableFx`, `getPanelBusState(sceneId)`,
`setPanelBusVolume/Mute/Solo(sceneId, …)`, `loadPanelBusFx(sceneId, pluginId)`
(model on `setTrackInstrument` `:2049-2151` — call engine, resolve name via scan
cache, update blob, `scheduleProjectSave`), `removePanelBusFx(sceneId, index)`,
`setPanelBusFxEnabled(sceneId, index, enabled)`, `showPanelBusFxEditor(sceneId,
index)`, `disengagePanelBus(sceneId)` (destroy + delete blob).

**`ensurePanelBus(sceneId)` — the durability linchpin (idempotent; ADOPT-first).**
*(Redesigned in revision — the original replayed the full blob on every reopen,
making the blob a second source of truth that clobbers native-editor tweaks
persisted in the `.sas`. See §3 sources-of-truth table.)*
```
busId = `bus:${this.pluginId}:${sceneId}`
0. no blob (or engaged absent)  → done. ensurePanelBus itself NEVER engages;
   auto-engage lives in getPanelBusState (§7.2), which writes the blob first.
   That split is what lets the meter's self-heal retry call ensurePanelBus at
   poll rate without it ever creating a bus behind the user's back.
1. ADOPT: engine.panelBus.list(sceneId) → folder with sasPanelBusId === busId?
   a. FOUND (normal reopen — .sas preserved folder + chain + built-in state):
      - re-apply blob.volume / muted / soloed (blob owns mixer values)
      - for each fx entry with rawState: panelBus.setFxState (raw path, §4 fact 4)
      - refresh blob's fx[] names/order/enabled FROM engine (engine owns structure)
   b. NOT FOUND (.sasproj import, pre-feature project, deleted folder):
      - engine.panelBus.create(sceneId, generatorType, busId)
      - for each fx in blob.fx (in order): loadFx → setFxState(rawState?) → setFxEnabled
      - apply blob.volume / muted / soloed
2. route any owned-but-unrouted tracks (ownership query :821-832):
   engine.panelBus.routeTrack(busId, trackId)   // also called on createTrack/adopt
3. refresh blob from engine (final state snapshot for export recipe)
```
Guard with an in-memory "realized this engine session" flag (like
`appliedFadeAutomationRef`, keyed by engine folder id so reopen re-fires);
re-run on engine-ready / scene-change and from `createTrack` (`:494` follow-up)
/ the tail of `adoptSceneTracks` so later tracks join. Also hook
`scheduleProjectSave` to refresh `fx[].rawState` from `getFxState` for raw
entries (captures native-editor tweaks into the blob for `.sasproj`/recipe).

**Scene duplicate integration** (E3/A7): after `duplicateSceneWithEngine`'s
clone-stamp pass (`scene-service.ts:461`), restamp the cloned bus folder via
`panelBus.restamp(clonedFolderId, bus:${pluginId}:${newSceneId})`. The copied
blob already points at the new scene's scope_id; without the restamp,
`ensurePanelBus` would miss the adopt and **rebuild a second folder next to the
stale-marked clone** — the test in §14 group 3 guards this exact case.

**Load-path integration** (A1): `engine-load.ts` consults the blob per
(plugin, scene); when engaged, newly created/re-added tracks are routed via
`panelBus.routeTrack` after create/adopt instead of being left under the scene.

**Renderer proxies** — one line each in `renderer-plugin-host.ts` after `:260`.
**No preload/IPC changes** (reflection dispatch).

---

## 10. Phase 4 — SDK: `PanelMasterStrip` + types (`sas-plugin-sdk`)

- New `src/components/PanelMasterStrip.tsx` (controlled, like a TrackRow): label +
  `VolumeSlider` + M/S buttons + an FX chip list (enable checkbox, remove ✕,
  optional Edit→native editor) + an "FX +" picker reusing the `TrackDrawer`
  "Pick"-tab markup (`:401-482`). For v1, **duplicate the ~70-line grid** (lower
  risk than refactoring TrackDrawer); extract a shared `<FxPickerGrid>` only if
  review prefers it.
- Props: `bus: { volume; muted; soloed; fx: BusFxView[] }`,
  `availableFx?: InstrumentDescriptor[]` (reuse the existing descriptor type),
  `soloedOut?`, `accentColor?`, controlled `fxPickerOpen` + `onToggleFxPicker`,
  `fxLoading?` + `onRefreshFx?`, and callbacks `onVolumeChange / onMuteToggle /
  onSoloToggle / onAddFx / onRemoveFx / onToggleFxEnabled / onShowFxEditor`.
- Add host-interface methods (**all optional `?`** for old-host compat) +
  `PanelBusState` / `PanelBusFxEntry` types to **both** copies of
  `plugin-sdk.types.ts` (`sas-plugin-sdk/src/types/…` and
  `sas-app/src/shared/types/…`). Barrel export in `index.ts`. Bump
  `sdk-version.ts` (`2.33.0 → 2.34.0`; re-check current before bumping). Build
  SDK dist.

Host methods to declare (optional):
```ts
getAvailableFx?(): Promise<InstrumentDescriptor[]>;
getPanelBusState?(sceneId: string): Promise<PanelBusState>;
setPanelBusVolume?(sceneId: string, volume: number): Promise<void>;
setPanelBusMute?(sceneId: string, muted: boolean): Promise<void>;
setPanelBusSolo?(sceneId: string, soloed: boolean): Promise<void>;
loadPanelBusFx?(sceneId: string, pluginId: string): Promise<PanelBusFxEntry>;
removePanelBusFx?(sceneId: string, index: number): Promise<void>;
setPanelBusFxEnabled?(sceneId: string, index: number, enabled: boolean): Promise<void>;
showPanelBusFxEditor?(sceneId: string, index: number): Promise<void>;
disengagePanelBus?(sceneId: string): Promise<void>;
```

---

## 11. Phase 5 — Mount the strip in panels (submodules)

> **STATUS: IMPLEMENTED** (2026-07-02), post-panel-core. The mount landed in
> TWO shapes: (1) ONCE inside the SDK's `GeneratorPanelShell` (above
> `slots?.beforeRows`) — every panel-core panel (synth, bass, and future
> migrations) gets the strip with zero panel edits; (2) direct mounts in the
> two legacy monolith panels (drums, instruments) at the top of their rows
> section. Both are driven by the new SDK `usePanelBus(host, activeSceneId)`
> hook (stale-scene-guarded reload on scene change + after every mutation;
> lazy FX-list load on picker open; mutation errors surface via the host's
> platform toast and state re-converges by re-read). Everything is
> feature-gated on `typeof host.getPanelBusState === 'function'` — which is
> also why the panel-core Phase-0 pin harness (mock host without the bus
> surface) stayed byte-identical. SDK 2.36.0 → 2.37.0; all plugin dists

> **v1.1 (2026-07-03, SDK 2.38.0):** strip polish — accent-tinted background
> + accent left edge (stands apart from track rows), master fader takes the
> free horizontal width, FX button shows `+` closed / `▴` chevron open (the
> drawer close idiom) — plus the **stereo bus OUTPUT meter**: two compact
> LevelMeter bars under the fader, fed by usePanelBus's ~15 Hz poll of
> `host.getPanelBusLevels` (engaged-only; tab-hidden pauses). An engaged bus
> that failed to realize (engine not up yet / scene unlinked) would poll a
> bus that does not exist forever, so the levels path fires a cooldown- and
> in-flight-guarded `ensurePanelBus` retry instead of returning null for good.
> Engine:
> `MeterManager::getBusLevels` reads the bus folder's LevelMeterPlugin via a
> bus-specific client map (weak-ref re-attach, pruned on disengage), and the
> chain tail invariant extends to `…FX, Volume & Pan, Level Meter` — meter
> pinned LAST = post-FX, post-fader output. New `panelBus.getLevels` RPC;
> `getPanelBusLevels` is ledger-excluded as renderer-poll.
>
> **2026-08-14 — meters are engine-PUSHED, polling is legacy.** N mounted
> panels × 15 Hz `panelBus.getLevels` polls (each an O(all-tracks) marker
> walk + 2 engine log lines + the per-plugin invoke lock) kept the idle
> engine near a full core. Now: the engine broadcasts ONE batched
> `panelBusLevels` event (~15 Hz, change-suppressed — idle projects send
> nothing; `MeterManager::getAllBusLevels` = one tree walk per tick;
> throttle policy in `LevelStreamPolicy.h`, stub-tested) while
> `panelBus.setLevelStreaming` is enabled. The app enables it only while
> ≥1 strip is on-screen (`panel-bus-level-stream.ts` refcounts
> `host.onPanelBusLevels` subscriptions, window hide/minimize pauses,
> `projectLoaded` re-asserts after engine restart). SDK ≥2.70 subscribes
> (`usePanelBus` push path + IntersectionObserver gating via
> `meterVisibilityRef`); the 66 ms poll remains only as the pre-2.70-host
> fallback, and the realize self-heal is re-homed onto the event relay.
>
> rebuilt. Compatibility was additionally proven live before mounting: an
> old-vs-new engine-binary A/B on a real pre-feature project (raw-XML
> new-funk.sas) produced identical scene lists, track membership, and
> byte-identical render output; zip-format `.sas` archives carry no engine
> hierarchy at all (DB-derived JSON), so their reopen path is the
> ensurePanelBus REBUILD leg by construction.

Mount `PanelMasterStrip` at the top of each panel's main section
(`SynthGeneratorPanel.tsx:1965`, `InstrumentGeneratorPanel.tsx:1650`, drum panel
equivalent). Per panel, mirroring the instrument-picker wiring
(`SynthGeneratorPanel.tsx:1628-1741`): add `busState / availableFx / fxLoading /
fxPickerOpen` state; lazy-load FX on picker open; call `host.getPanelBusState?.()`
in `loadTracks` (the `panelTrackOrder` read site); feed `soloedOut` from the
existing `useAnySolo(host)` hook so panel solo composes with track-solo dimming;
**guard the whole strip on `typeof host.getPanelBusState === 'function'`** so the
panel still runs on an older host. Rebuild the consuming plugins.

**Mute/solo UI semantics:** bus mute is a parent-folder mute (multiplies with
child mute — un-muting a track while the bus is muted keeps it silent); bus solo
joins the global solo set; the engine owns effective-mute, so no per-track
recomputation in the UI. Strip takes `soloedOut={anySolo && !bus.soloed}`.

Roll out **one panel per PR** (synth first), each behind the
`typeof`-guard, so a regression is bisectable to a single submodule bump.

---

## 12. Phase 6 — Ableton "bus recipe" (`sas-app`)

Stems need **no change** (engine renders bussed children dry). Add metadata only:
```ts
// ableton-export.types.ts
interface AbletonBusRecipe {
  layer: AbletonLayer;                 // which panel
  volume: number; muted: boolean; soloed: boolean;
  fx: Array<{ name: string; pluginId: string; enabled: boolean; state?: string }>;
  bakedIntoStems: false;               // explicit: bus FX is NOT in the WAVs
}
// add `bus?: AbletonBusRecipe[]` to AbletonSceneEntry (:93-106)
```
- `AbletonExportDeps`: add `readBusRecipe?(projectId, sceneId)` symmetric with
  `readMix` (`:116`). Call in `buildOneScene` after assembling entries (precedent:
  `entry.mix = p.mix` at `:318`).
- Implement in `createDefaultAbletonExportDeps` (`:361-415`): read the `panelBus`
  `plugin_data` blobs for the generator plugin_ids (scope `'scene'`, key
  `'panelBus'`), map plugin_id → Ableton layer. Read-only, like `readMix`.
- **Expectation-setting (v1):** the recipe is *informational* — `scene.json`
  tells the user (or an agent) "group these stems, add this comp at this state".
  The Ableton extension does NOT auto-create a Group/Return track from it.
  Never let any export path claim "rendered as heard" while a non-linear bus is
  active.

---

## 13. Phase 7 — Agent/CLI parity (`sas-app`)

> **STATUS: IMPLEMENTED** (2026-07-02). `bus-tools.ts` registers
> `dsl_bus_inspect` / `dsl_bus_volume` / `dsl_bus_set_fx` (scene-scoped).
> Parity is BY CONSTRUCTION rather than via an extracted service: handlers
> route through the new `invokePluginHostMethod` export in
> `ipc-plugin-host.ts` — the same per-plugin serialized chain + prelude the
> renderer uses — so agents execute the identical `PluginHostImpl` bus
> methods as the panel UI and never race a panel's calls. Panel selector
> accepts drums/instruments/synths/bass (+ singular aliases) or raw
> generator plugin ids. `bus:updated` domain event added. The PluginHost
> coverage ledger's planned entries flipped to covered; AST prereq graph
> records `['project_bound', 'scene_active']` for all three. Tests:
> `bus-tools.test.ts` (13 cases).

Per the platform's single-tool-surface rule (see `sas-app/CLAUDE.md`), ship a
minimal set so chat/CLI reach what the UI reaches:
- `dsl_bus_inspect` (read: engaged/volume/mute/solo + FX chain per panel)
- `dsl_bus_volume` (set panel bus volume; mute/solo via params)
- `dsl_bus_set_fx` (add/remove/enable/clear a bus FX by display name; clear
  disengages the bus)

These three names are already recorded as `status: 'planned'` entries in the
PluginHost coverage ledger (`plugin-host-coverage-ledger.ts`) — its
enforcement test flips them to covered the moment the tools register, so
Phase 7 cannot ship half-wired.

Model on `preset-tools.ts` (`dsl_shuffle_preset`): `requireProjectAsync('<tool>')`
+ a panel selector (by layer/plugin_id) + structured `mkRemediation(...)` codes
(`no_project_bound`, `unsupported_value`, `engine_unreachable`) +
`makeDomainEvent` + `scope:'scene'` + `autoBindSceneId`. Register in
`register-all-tools.ts` next to `fxTools`/`presetTools`. Both tools call the
**shared bus service from §9** — never a parallel implementation. Also map the
Phase-0 `BUSSED_SCENE_CLONE_UNSUPPORTED` engine error in `deck_load_scene` to a
remediation envelope. Run `npm run generate:prereq-graph` if the AST graph
doesn't pick up the prereq. Defer per-parameter automation (`dsl_bus_fx_param`).

---

## 14. Tests (blockers, not optional)

**Group 0 — Phase 0 (all inert-today refactors; run with the Phase 0 merge):**
- engine: `getRoutedTracks`/`duplicateScene` behavior unchanged on flat scenes
  (existing ctest stays green); NEW: a folder nested under a scene is (a) never
  listed by `getSceneList`, (b) its tracks still counted by `getRoutedTracks`,
  (c) deep-copied by `duplicateScene`, (d) rejected by `cloneSceneToDeck` with
  `BUSSED_SCENE_CLONE_UNSUPPORTED`.
- app: ghost-heal attributes a nested track to the right scene;
  prereq-graph reports the scene (not the folder) as `sceneId`.
- **Inert-when-unused invariant:** load a pre-feature project, assert the
  engine track/scene lists and a full-mix render hash are identical before/after
  the Phase 0 + Phase 1 binaries. This is the feature's standing kill-switch
  proof; keep it green forever.

**Group 1 — Engine bus (`ctest`; FX-rendering assertions need the
full engine build, model on `test_scene_renderer_integration`):**
1. **dry-stem vs full-mix render** — full-mix includes the bus compressor;
   `trackIds:[leaf]` stem is dry. *(The §4-fact-2 contract test; write first.)*
2. submix routing parity — all bus leaves share one device.
3. mute/solo composition — leaf mute, bus mute, panel solo (derived leaf
   expansion incl. a track added AFTER solo engaged), composition with
   track-solo + scene-mute.
4. loop-b bakes the bus (render path).
5. lifecycle — destroy reparents children + prunes solo sets; scene delete
   removes the subtree; NO reap on last-track-leave (bus + blob survive).
6. itemID stability across bus engage/disengage; `sasPanelBusId` survives
   save→load round-trip.

**Group 2 — App (all three must pass: `npm test`, `npx tsc --noEmit`,
`npx eslint . --ext .ts,.tsx`):**
- `plugin-host-bus.test.ts` — real in-memory SQLite, **mock only the engine**
  (seed-over-mocks rule). Assert scoping (a synth host's bus never touches a drum
  host's blob) + blob round-trip + blob-refresh-on-save.
- **adopt-not-replay on reopen** *(the durability test)*: host A engages bus +
  2 FX; simulate reopen (fresh host, new engine ids, engine reports the folder
  with marker + a *drifted* built-in FX state); assert `ensurePanelBus` adopts,
  does NOT reload/replace the chain, re-applies ONLY rawState entries +
  mixer values, and the drifted built-in state is preserved + captured back
  into the blob.
- **rebuild fallback**: same blob, engine reports NO marked folder (`.sasproj`
  import case) → chain rebuilt from blob in order with states.
- **scene-dup restamp**: duplicate a bussed scene → exactly ONE bus folder in
  the copy, marker == `bus:${pluginId}:${newSceneId}`, no double-bus after
  `ensurePanelBus` runs for the new scene.
- Ableton recipe — `manifest.scenes[0].bus` carries volume + FX names +
  `bakedIntoStems:false`; stems unchanged.
- SDK `PanelMasterStrip.test.tsx` (in `sas-app/src/plugins/sdk/__tests__/`) — use
  `fireEvent.change`/`click`, **not** PointerEvent drag (jsdom has no
  PointerEvent; range input + buttons sidestep it).

**Build:** bump SDK version; rebuild SDK dist + the 3 panel plugins; rebuild +
stage the native engine and verify the staged resources in the producer workspace.

---

## 15. Ordered implementation sequence

0. **Pre-req:** land track-identity **Stage 3** (delete display_name adoption
   fallbacks) first, or include the A2 pool fix in Phase 0. Do not run this
   project concurrently with the track-identity branch work — they touch the
   same adoption code.
1. **Phase 0** (§6) — hierarchy hardening. Full suites + group-0 tests green.
   **Merge to main on its own.** Soak it through normal use of scene dup /
   ghost heal / scene lists before starting Phase 1.
2. **Phase 1** (§7) — engine bus: baseline ctest → markers/resolver → lifecycle
   → mute/solo → RPCs → group-1 ctest green → `build:native:engine` +
   `verify-resources`.
3. **Phase 2** (§8) — TS wrappers + FX scan cache.
4. **Phase 3** (§9) — host mixin + blob + `ensurePanelBus` (adopt-first) +
   scene-dup restamp + engine-load routing + renderer proxies.
5. **Phase 4** (§10) — SDK component + types + version bump; build SDK dist.
6. **Phase 5** (§11) — mount in panels: synth → instruments → drums, one PR
   each; rebuild plugins.
7. **Phase 6** (§12) — Ableton recipe.
8. **Phase 7** (§13) — agent/CLI tools.
9. **Tests** (§14) + final `npm test` / `tsc` / `eslint` + rebuilds.

Each phase ends with its test group green; a failure gates the next phase
(top-level Test Discipline).

---

## 16. Critical files

| Layer | File | Role |
|---|---|---|
| Engine scenes | `sas-audio-engine/src/SceneManager.cpp` (`getRoutedTracks` :514-527, `getSceneList` :207-228, `duplicateScene` :663-685, remapIDs pattern :603-624) | Phase-0 membership/enumeration/dup fixes; bus lifecycle |
| Engine render | `sas-audio-engine/src/SceneRenderer.cpp` (`findSceneTracks` :721-747, filter :61-97, unmute :256-286) | folder render bits (§4 fact 2) |
| Engine plugins | `sas-audio-engine/src/PluginManager.cpp` (:681-690, :191-246) | marker-gated bus plugin resolver |
| Engine routing/clone | `sas-audio-engine/src/DeckManager.cpp` (:652-924 clone gate; :986-1250 dead) | loop-a clone gate |
| Engine persistence | `sas-audio-engine/src/ProjectManager.cpp` (:22-29, :216-224, :232-240) | why adopt-by-marker works (§4 fact 3) |
| Engine RPC | `sas-audio-engine/src/IPCServer.cpp` (:783) | `panelBus.*` methods |
| Host + persistence | `sas-app/src/main/services/plugin-host-impl.ts` (:78, :740-773, :821-832, :908-917, :2049-2151) + new `plugin-host-mixins/bus.ts` + shared bus service | `ensurePanelBus`, blob |
| Load path | `sas-app/src/main/handlers/engine-load.ts` (:1497-1507, :1572-1595, :1670-1732) | bus routing on load; raw-state precedent |
| Reconciliation | `sas-app/src/main/services/track-reconciliation-service.ts` (:198) + `prerequisite-graph.ts` (:152-167) | Phase-0 scene attribution fixes |
| Scene dup (app) | `sas-app/src/main/services/scene-service.ts` (:461, :464-491) | restamp hook; blob copy (already works) |
| Engine TS wrapper | `sas-app/src/audio-engine/engine-mixins/bus.ts` + `bridge-interface.ts` (:315-363) | RPC client |
| Scan | `sas-app/src/main/services/plugin-scan-cache.ts` (:100-108) | `getAvailableFx` |
| Renderer proxy | `sas-app/src/renderer/services/renderer-plugin-host.ts` (after :260) | host proxies |
| SDK | `sas-plugin-sdk/src/components/PanelMasterStrip.tsx` + both `plugin-sdk.types.ts` + `sdk-version.ts` | strip + types |
| Panels | `sas-{synth,instrument,drum}-plugin/*Panel.tsx` (mount @ section top, wiring @ synth :1628-1741) | UI mount |
| Export | `sas-app/src/main/services/ableton-export-service.ts` (:219-354, :408-413) + `ableton-export.types.ts` (:53-106) | bus recipe |
| Tools | `sas-app/src/main/tools/bus-tools.ts` + `register-all-tools.ts` + `deck-load-tools.ts` | agent/CLI parity + clone-gate remediation |

---

## 17. Manual end-to-end verification

Run `ENABLE_TEST_SERVER=true npm run electron:dev > output.log 2>&1`, then:
1. Engage a **drum-bus compressor**, play **loop-a** → hear glue across the kit.
2. Bounce to **loop-b** → sounds the same (validates render-path + §4 fact 2).
3. **Export to Ableton** → per-track stems are dry; `scene.json` has the `bus`
   recipe with `bakedIntoStems:false`.
4. **Reopen the project** → bus + FX + volume/mute/solo come back. Then the
   sharper version: open the compressor's **native editor**, change its
   threshold, save, reopen → the tweak survives (validates adopt-not-replay).
5. **Duplicate the bussed scene** → copy has its own working bus; original
   unaffected; no double-folder (validates restamp).
6. **Panel solo** dims other panels; add a new track to the soloed panel → it
   joins the solo audibly (validates derive-at-apply solo).
7. Drive `dsl_bus_volume` / `dsl_bus_set_fx` via the `sas` CLI → same result as
   the UI. Try `deck_load_scene deck=loop-a` on a bussed scene → clean
   remediation, not silence.
8. Scene list sanity: bus never appears as a scene anywhere (UI, `sas` scene
   list, chat-plugin disambiguation).

---

## 18. Risks / honest call-outs

- **The 4th hierarchy level is the real cost — but it is now enumerated, not
  vague.** §5 lists every 3-level assumption with a verdict: 4 engine breaks
  (E1-E4; E5 dead), 5 app-side needs-change (A1-A5), and the rest verified
  safe. Phase 0 clears all of them as an independently mergeable no-op refactor
  — if flakiness appears, it appears there, alone, against existing suites.
- **Loop-b risk from the original draft is retired**: loop-b is already
  render-path only; `cloneTransitionToDeck` is dead; the only clone exposure is
  the loop-a agent tool, which gets a structured gate instead of a rework.
- **Reload survival is adopt-first, not replay** — the `.sas` natively persists
  the bus (§4 fact 3); the blob only re-applies raw-VST3 state + mixer values,
  rebuilds solely on `.sasproj` import / missing folder, and is refreshed from
  the engine on save. Two-sources-of-truth drift (the original design's main
  durability bug: blob replay clobbering native-editor tweaks) is designed out;
  the §14 "adopt-not-replay" test guards it.
- **Multi-repo, multi-day effort:** engine C++ + app + SDK + 3 panel submodules,
  each with its own build/stage step. Phase-per-PR sequencing (§15) keeps each
  step bisectable.
- **Scheduling hazard:** overlaps the in-flight track-identity overhaul in
  `adoptSceneTracks` — land Stage 3 first (§15 step 0).
- **Bus FX is fundamentally not decomposable into per-track stems** — handled
  *by design* via the dry-stems + recipe contract; the recipe is informational
  in v1 (no auto Group-track in Live); never let any export path claim
  "rendered as heard" while a non-linear bus is active.
- **CPU/latency watch item:** a lookahead limiter/comp on a bus introduces
  plugin-delay; the engine's PDC handles it in both live and render graphs, but
  verify by ear in §17 step 1-2 with a known-lookahead plugin before calling
  the feature done.
- **FOUND + FIXED in live use (2026-07-02): dangling-editor SIGSEGV.** The
  strip made it one click to remove/reorder a bus FX while its native editor
  window floated. `PluginManager::m_editorWindows` held a RAW plugin pointer
  and no chain mutation closed windows — the next interaction with the
  orphaned window (its close button, per crash logs 18154/23668) flushed a
  destroyed plugin → SIGSEGV. Pre-existing for track FX (the agent-only rack
  never removed-while-open); the bus UI surfaced it. Fix (both directions):
  `closeAllEditorsForTrack()` destroys a track/bus's editor windows
  synchronously (message thread) at the top of `loadPlugin`,
  `loadBuiltInPlugin`, `removePlugin`, and `movePlugin` — mutations both
  destroy instances AND shift the `trackId:pluginIndex` window keys — plus a
  ref-counted `te::Plugin::Ptr` keep-alive inside `PluginEditorWindow` with a
  detached-plugin guard (skip flush/save when `getOwnerTrack()` is null) so
  any future path that misses the sweep degrades to a clean close instead of
  a crash.

## 19. Sidechain (kick→bass ducking) — the bus "Duck" control (2026-07-29)

**The feature**: Kickstart-style ducking on a panel bus — the panel's summed
output dips on every kick in the scene and pumps back between hits. NOT a
compressor and NOT audio-triggered: the duck envelope is derived from the
scene's **kick MIDI onsets** and applied by a custom engine gain-shaper. The
bass panel ships the control first (`features.busSidechain`); any panel-core
panel can opt in.

### Why MIDI-derived (design decision, do not "upgrade" to audio sidechain)

The legacy engine's compressor sidechain was evaluated and rejected for four load-
bearing reasons: `sidechainSourceID` is NOT remapped by `EditItemID::remapIDs`
on scene clone/duplicate (a cloned scene's compressor would keep pointing at
the ORIGINAL scene's kick — fatal, deck cloning is core); one source per
plugin (scenes can hold several kick tracks); `useSidechainTrigger` is a
CachedValue unreachable via `plugin.setParameter`; and per-layer stem renders
(`trackIds` filter) drop the source track from the graph → silent detector.
MIDI derivation gives mute-independence (the standard "ghost kick" DAW
behavior), multi-kick union for free, clone-safety by construction (state
carries no ID references), and identical live/render behavior.

### Engine: `sas::DuckerPlugin` (`sas-audio-engine/src/DuckerPlugin.h/.cpp`)

- Registered as built-in type **`sasDucker`** in the PluginManager ctor;
  display name "Sidechain Ducker". Lives in the bus chain **before Volume &
  Pan** (tail stays `…FX, Ducker, Volume & Pan, Level Meter` — created via
  `loadBuiltInPlugin`, so the §4 tail invariants hold by the same code path).
- ValueTree state (flat properties, clone-safe): `amount` (automatable,
  0..1), `duckPreset` (`subtle|classic|hard`), `duckOnsetsQn` (CSV,
  quarter-notes, scene-relative), `duckLengthQn`, `duckLoopQn`.
- **Phase source**: launcher playback uses a playing `LaunchHandle`'s
  played-range LENGTH from the plugin's own track subtree (discovered on a
  250 ms message-thread timer, swapped under a SpinLock) — launch-position
  independent, because the transport free-runs and scenes launch at
  arbitrary bars. Offline renders / arrangement playback fall back to edit
  PPQ (timeline clips sit at beat 0). Both wrap by `duckLoopQn`.
- All preset curve constants live in ONE table (`kDuckerPresets`) — tune by
  ear there. Envelope math is free-function (`duckerEnvelope`/`duckerGain`)
  and unit-tested in `tests/integration/test_ducker_integration.cpp`.
- RPCs: `panelBus.setSidechain` (find-or-create + full config write,
  idempotent) / `panelBus.getSidechain`.

### App: derivation + persistence + refresh

- **Trigger set** (`src/main/services/kick-onset-service.ts`): tracks in the
  scene where `isKickRole(normalizePluginRole(role))` (normalize FIRST — the
  drum panel writes raw folder names like `'kick'`) AND `plugin_id !=` the
  requesting panel. That second clause resolves the 808 ambiguity: a
  drum-panel 808 triggers, a bass-panel 808 ducks. Onsets = union of
  `midi_data` note starts (beats), deduped; loop span = bars × N × 4/D.
- **Trigger NOTE filter (2026-08-16)**: `kicks`/`808s` are dedicated lanes —
  every note is a kick at whatever pitch the sampler maps. A `drums`-role
  track is a WHOLE KIT on one lane (loops, imported MIDI, migration-056
  rows), so it contributes only its GM kick pitches (35/36); hats and snares
  no longer trigger the pump. An off-GM kit (no 35/36 at all) keeps every
  note — a busy pump beats a silently dead one, and it preserves the
  pre-filter behaviour exactly.
- **Per-hit velocity (2026-08-16)**: onsets carry a LOOP-RELATIVE velocity in
  0..1 (loudest trigger = 1.0), pushed as the parallel `onsetVels` array and
  encoded in the ducker's CSV as `qn:vel` tokens. The engine scales each
  hit's dB depth by `duckerVelocityScale(vel, preset.velSens)`, so hard hits
  duck deeper than ghost notes. Loop-relative normalisation is what makes it
  free: an evenly-programmed loop normalises to all-1.0 → scale 1.0 → the
  render is BIT-IDENTICAL to the velocity-blind duck (waveform-proved in
  `test_bus_dsp_render_audio.cpp`). Layered kicks inside the dedupe epsilon
  collapse to one hit at the harder velocity. `velSens` lives in
  `kDuckerPresets` — the same one-table, tune-by-ear surface as the depths.
- **Duck length (2026-08-16)**: `blob.sidechain.length` is a SYMBOLIC
  division (`preset | 1/8 | 1/4 | 1/2 | bar`), resolved to `duckLengthQn` at
  push time so `bar` follows the scene's meter (`deriveSceneBarQn`) exactly
  like the loop span. `preset` → 0 → the preset curve's own hold+release
  span. The engine half already existed; this wires the knob.
- **Persistence**: `PanelBusBlob.sidechain = { amount, presetId }` — the two
  user knobs ONLY. **Onsets are never persisted app-side**; every push
  re-derives them (self-healing: regenerated kicks, clones, imports). The
  ducker itself persists in the `.sas` like any chain plugin, so reopen
  sounds right immediately; `ensurePanelBus` ADOPT re-pushes fresh onsets
  once per session, and the REBUILD path (.sasproj import) recreates the
  ducker from `blob.sidechain` — it is deliberately in
  `HIDDEN_BUS_PLUGIN_NAMES`, so it never appears in `blob.fx`, panel FX
  lists, or the export recipe.
- **Refresh** (`src/main/services/sidechain-refresh-service.ts`): a
  DomainEventBus subscriber (document-dirty pattern) re-pushes every
  configured bus after `track:midi-written/midi-generated/created/deleted/
  role-changed/scene-changed` and `scene:bars-changed/time-signature-changed`
  (300 ms debounce). Panel-path MIDI writes now emit `track:midi-written`
  from the host midi mixin (agent tools already emitted via ToolRegistry).
  BPM changes need nothing — onsets are quarter-notes; the ducker converts
  per block via the tempo sequence. Meter note: `getPPQTime()` is
  quarter-notes regardless of meter, so 4/4 stays bit-identical.
- **Refresh host call**: `refreshPanelBusSidechain` is system-facing —
  scene-explicit, NOT active-scene-asserted, and invoked with
  `activeSceneId=undefined` so background-scene refreshes never repoint a
  panel's scene context.

### Render/stems contract (unchanged, now load-bearing for ducking)

Full-scene renders and loop-b's baked WAV include the bus chain → **ducking
bakes in, kick-mute-independent**. Per-layer stems, frozen stems, and
Ableton-export stems drop the bus folder (§4 fact 2) → **dry of the duck**,
exactly like every other bus FX. `layer_stems` content hashes ignore bus FX —
correct, no invalidation needed.

**Why the frozen stem MUST stay dry** (proved 2026-08-16, waveform): freezing
renders with `trackIds: [engineTrackId]`, which clears the bus folder's render
bit, and the stem clip then goes back onto the SAME track inside the bus with
only that track's own chain disabled (`PluginManager::setSoundChainEnabled`
skips nothing above the track). The live bus applies the duck once, on playback
and in every full-mix render. Baking it into the stem would duck the frozen
track TWICE — the same trap that makes transition scenes refuse to freeze.
Proofs: `Render audio: bus-level Ducker ducks a routed track in full-scene
renders` (brackets ONE application: ratio < 0.6 but > 0.35) and `Render audio:
freeze-style stem of a bussed track is DRY of the duck`.

Known consequence, not a bug in the freeze path: single-track EXPORTS
(`export-audio.ts` track bounce, Ableton stems) use the same `trackIds` filter,
so a bass stem handed to another DAW carries no duck even though the bounce
calls itself "as heard".

### Surfaces

- SDK 2.52.0: `getPanelBusSidechain`/`setPanelBusSidechain` host methods,
  `PanelBusSidechainState`, `usePanelBus` sidechain state + debounced
  handlers, `PanelMasterStrip` DUCK cluster (amount slider + preset select +
  "no kicks" hint), `PanelFeatureFlags.busSidechain`.
- SDK 3.2.0: `PanelBusDuckLength` + optional `length` on the state (absent =
  'preset', so pre-3.2.0 hosts still typecheck), a fifth
  `setPanelBusSidechain` arg, `onSidechainLengthChange` on `usePanelBus`, and
  the strip's `bus-sidechain-length` select (Auto / 1/8 / 1/4 / 1/2 / Bar).
  Every handler threads ALL four knobs so changing one never resets another.
- Agent: `dsl_bus_sidechain` (read/set) + a `sidechain` section in
  `dsl_bus_inspect`. Coverage-ledger entries live in
  `plugin-host-coverage-ledger.ts`.
- GHOST PUMP (2026-07-31): `source = kicks | four-floor | eighths` — non-kick
  sources push a synthetic onset grid (`deriveGhostOnsets`: every beat / every
  8th across the loop), so the pump works with no kicks at all. Source rides
  the blob; the strip's DUCK cluster grew a source select
  (`bus-sidechain-source`); the "no kicks" hint only fires for source=kicks.
- Tests: `test_ducker_integration.cpp` (engine — envelope math, onset-index
  lookup, `duckerVelocityScale`, velocity CSV round-trip incl. clamping and
  short tables), `kick-onset-service.test.ts`,
  `sidechain-refresh-service.test.ts`, `plugin-host-bus-sidechain.test.ts`,
  `bus-sidechain-tool.test.ts`, `panel-master-strip-sidechain.test.tsx`, and
  the WAVEFORM proof `test_bus_dsp_render_audio.cpp` (renders a tone through
  the ducker and asserts the RMS dip at each onset + recovery + amount-0
  flatness on the actual audio).

## 20. Motion (tempo-locked filter wobble/sweep) — the bus "WOB" control (2026-07-30)

**The feature**: a per-sample filter motion engine on a panel bus — dubstep/
riddim wobble (LFO on a resonant SVF low/high/band-pass), gate chops (square
shape), and build sweeps (cutoff travels `sweepFromHz→sweepToHz` across the
scene loop). NOT parameter automation and NOT block-rate modulation: the app
pushes a declarative quarter-note-domain config and the engine's custom
`MotionFilterPlugin` ("sasMotionFilter", `sas-audio-engine/src/
MotionFilterPlugin.{h,cpp}`) renders it **per sample** against the edit's
tempo sequence — block-size independent, so live playback and offline
`SceneRenderer` bounces produce identical motion (the sasDucker determinism
contract; same LaunchHandle-live / edit-PPQ-render phase source). The bass
panel ships the control first (`features.busMotion`); any panel-core panel
can opt in.

### Facts

- **Units are quarter-notes, scene-relative**: LFO `rateQn` is a PERIOD
  (1 = 1/4-note wobble, 0.5 = 1/8, 1/3 = 1/8T), `patternQn` is per-bar
  periods (phase restarts at each bar line — the riddim "1/4 1/4 1/8 1/16T"
  gesture), `barQn`/`loopLengthQn` come from the scene's meter + bars. BPM
  changes need NO refresh (per-sample tempo conversion); bars/meter changes
  re-push via the bus-DSP refresh service.
- **Cutoff math is log-frequency**: LFO closes the filter `depthOct × amount`
  octaves below `baseHz` (every shape starts OPEN at the cycle boundary so
  the "wow" leads on the grid); sweeps interpolate `from→to` in octave space
  (`lin` or squared-progress `exp`). Resonance 0..1 maps to Q 0.707..~8.
  Filter is a TPT SVF with a ~1.5 ms one-pole cutoff smoother (zipper/click
  control); per-channel state, ScopedNoDenormals.
- **Config lifecycle mirrors the Duck exactly**: blob-persisted knobs
  (`PanelBusBlob.motion` — never barQn/loopLengthQn, those re-derive on every
  push), `panelBus.setMotion`/`panelBus.getMotion` RPC (plus track-scoped
  `plugin.setMotion`/`plugin.getMotion` twins for a future dsl_track_motion),
  find-or-create via `PluginManager::setMotionConfig` (tail invariant intact),
  `HIDDEN_BUS_PLUGIN_NAMES` carries 'Motion Filter', ensure ADOPT/REBUILD
  re-push once per session, amount 0 idles the plugin but keeps the settings.
- **Refresh**: the sidechain refresh service is now the bus-DSP refresh
  service — rows carry `{sidechain, motion}` flags and invoke
  `refreshPanelBusSidechain` / `refreshPanelBusMotion` per capability (same
  300 ms debounce, same activeSceneId=undefined discipline). Motion only
  needs the scene-shape events but rides the full event set (idempotent).

### Render/stems contract (same as the Duck)

Full-scene renders and loop-b's baked WAV include the bus chain → **motion
bakes in**. Per-layer stems, frozen stems, and Ableton-export stems drop the
bus folder (§4 fact 2) → dry of the motion. `layer_stems` content hashes
ignore bus FX — correct, no invalidation needed. The engine render cache is
still write-only (always re-renders); the DeckManager TODO now documents the
invariant that motion/duck/automation state MUST join the cache key before
reuse is ever enabled.

### Surfaces

- SDK 2.54.0: `getPanelBusMotion`/`setPanelBusMotion` (merge-semantics
  update) host methods, `PanelBusMotionState`/`PanelBusMotionUpdate`,
  `usePanelBus` motion state + debounced amount handler + rate/shape
  handlers (strip rate picks clear agent-authored patterns),
  `PanelMasterStrip` WOB cluster (depth slider + note-value rate select +
  shape select; patterns render as a disabled "Pattern" option),
  `PanelFeatureFlags.busMotion`.
- Agent: `dsl_bus_motion` (read/set; presets wobble-1/4|1/8|1/8T|1/16,
  gate-1/8|1/16, sweep-up|down, off; rate/pattern as note-value tokens;
  applying a musical preset while silent raises amount to 0.8) + a `motion`
  section in `dsl_bus_inspect`.
- AMP TARGET (2026-07-31): `target = filter | amp` — amp drives GAIN from the
  same QN envelope (true trance gate / level ride; no filter in circuit;
  amount 1 chops to silence). The gate-1/8|1/16 presets are amp gates; the
  WOB cluster grew a Filt|Gate select (`bus-motion-target`). Engine:
  `motionGateGain` + a linear gain smoother beside the octave one; waveform
  proof in `test_bus_dsp_render_audio.cpp` (amp-gate chop case).
- PAN TARGET + RANDOM SHAPE (2026-07-31, SDK 2.55.0): `target = pan` swings a
  balance-law auto-pan from the same envelope (unity at center — the law only
  attenuates the far side, so amount 0 is a true bypass and the sum stays
  level; mono buffers pass dry; amount = swing width). `shape = random` is a
  sample-and-hold step per LFO cycle whose level is a splitmix64 HASH of the
  cycle index (`motionOpenness`/`motionCycleIndex`/`motionRandomValue`) —
  position-pure, so live == render bit-identical and the pattern repeats with
  the loop. Presets: pan-1/2, pan-1/4, trem-1/8 (sine amp = tremolo),
  random-1/16 (S&H filter squelch). Strip: Pan in the target select, Rnd in
  the shape select, 1/2 in the rate select. Waveform proofs: pan-target
  channel-dominance alternation + level-neutral sum; random steps match the
  hash prediction within 5% and repeat at loop wrap.
- PANEL ROLLOUT (2026-07-31): pad, synth, arpeggiator, and ensemble panels
  flipped `busSidechain: true` + `busMotion: true` (bass shipped both first).
  Drum + instrument panels still render the strip without the DSP props —
  the known asymmetry. Loops got a bus with both clusters in S-027 (§21);
  stems/recorder have no panel bus. Coverage-ledger entries in
  `plugin-host-coverage-ledger.ts`; routing rule in the sas-terminology
  skill ("wobble ≠ duck").
- Tests: `test_motion_integration.cpp` (engine: pure cutoff/shape/pattern
  math, SVF DC + stability, find-or-create, clone),
  `plugin-host-bus-motion.test.ts`, `bus-motion-refresh.test.ts`,
  `bus-motion-tool.test.ts`, `panel-master-strip-motion.test.tsx`, and the
  WAVEFORM proofs `test_bus_dsp_render_audio.cpp` (square-wobble brightness
  alternation at the musical rate, sweep brightening across the loop, the
  panel-bus routed path, and block-size determinism measured at ±2 samples —
  renders bypass the -14 dBFS normalise/limit stage, which is a whole-file
  gain keyed to each file's own statistics).

---

## 21. Loops bus (S-027, 2026-09-26)

Steve (D-018): "the sas-loops-plugin needs a plugin bus similar to drums such
that a compressor or any fx can be applied". Design picks (D-020): bus FX stay
local like drums (Q1); fader + FX + Duck/WOB, loops are duck/WOB TARGETS at
amount 0 and never a duck source (Q2); existing loops auto-route into a
neutral bus on first open (Q3, the 08-10 rule); the MIDI gaps G1/G3 fixed in
the same pass (Q4).

### What was MIDI-only, and what changed

The engine bus is track-kind agnostic (`routeTrackToPanelBus` reparents any
AudioTrack; renders, solo, meters, restamp, S-023 adopt, the freeze snapshot's
bus route and the Duck/WOB phase source are all clip-kind agnostic). The
MIDI-only piece was the app's idea of which tracks belong to a panel.

- **Ownership (H1).** `panelBusOwnership` (`plugin-host-mixins/bus.ts`): for
  the `sample` generator it reads the scene's `sample_tracks` rows ONLY
  (project-scoped, `binding_status != 'deleted'`) and resolves each to its LIVE
  engine track by `sasTrackId` through `findLiveSampleEngineTrack` in ONE
  `getTrackList` (`panel-bus-route.ts` `resolveSampleBusMembers`). Project open
  NULLs `engine_track_id`, so the stored id alone would make the bus see zero
  loops right after a reopen. A failed list falls back to the stored ids and
  reports `ownsUnresolvedTracks` so the auto-engage gate never reads it as "no
  loops". Read-only: the bus never writes `sample_tracks`. Convention: every
  sample track in a scene belongs to `@signalsandsorcery/loops`; only ONE
  `sample` generator may exist (sample_tracks has no plugin_id).
- **Route on create (H2, and the host half of G1).**
  `routeTrackToEngagedPanelBus` / `routeSampleTrackToLoopsBus`
  (`panel-bus-route.ts`): best-effort, never engages, never throws, no-op
  without an engaged blob. Called from `createSampleTrackInScene` (panel adds,
  From disk, fits, crossfade/fade/effect tracks, riser tool, Transition
  Designer), the SampleTrackLoader CREATE leg and the post-full-reload sample
  recreate (`engine-load.ts`; a linked/found track is never moved), Import
  "From scene" (`track-import-tools.ts`, sample → loops bus, MIDI → the owning
  panel's bus), and `PluginHostImpl.createTrack` (every MIDI panel's new
  tracks).
- **Mount.** The loops panel mounts `usePanelBus` + `PanelMasterStrip` at the
  top of its track list and calls `panelBus.notifyTracksChanged()` (SDK 3.19.0,
  slice S8) at the end of every non-stale track load (sas-loops-plugin, slice
  S2). No new host API.

### Pre-existing gaps closed in the same pass

- **G1** new tracks were not routed until the next bus read: route on create
  (above). The first track in a scene still engages on the next
  `getPanelBusState` (auto-engage stays a read-side, active-scene decision), so
  panels re-read the bus after each track load: `usePanelBus().notifyTracksChanged()`
  (SDK 3.19.0, slice S8; `GeneratorPanelShell` wires it, the drum/instrument/loops
  monoliths call it themselves).
- **G2** legacy `tracks` rows with NULL `plugin_id` matched EVERY MIDI panel's
  ownership query, so two engaged buses pulled the same track back and forth.
  The MIDI branch now requires `plugin_id = <panel>`; `adoptSceneTracks` still
  claims such a row for exactly one panel, whose bus then routes it.
- **G3** the load paths' `addTrackToScene` (preserved tracks, reused tracks)
  and the agent tools `scene_add_track` / `scene_move_track` pulled bussed
  tracks OUT of their bus (engine GUARD 4 was direct-parent only). App side,
  they now skip the move when the track is already anywhere in the scene's
  subtree (`scene-membership.ts`, ancestor-derived `SceneInfo.trackIds`); when
  membership cannot be read they behave exactly as before. Engine side (slice
  S7), GUARD 4b makes `addTrackToScene` a no-op for a track inside one of the
  scene's marked panel buses.
- **G4** `adoptSceneTracks` claimed unclaimed legacy `tracks` rows for EVERY
  active plugin, loops included, re-labelling them `plugin_id=loops,
  content_type='sample'`. The sample generator now adopts only rows stamped
  with its own id and never claims.

### Parity

| Surface | Loops bus |
|---|---|
| Whole-scene renders (loop-b bake, export_audio scene mode, previews, render cache, arrangement export) | Sum through the bus once the loops are routed; no code change |
| Per-track stems (push, Ableton, freeze) | DRY of the bus, as for every panel (§4 fact 2) |
| Arranger push | (The desktop push service, `loadTrackMeta` included, was removed in S-591C, #268.) Bus FX NOT carried (Q1, follow-up S-034). The bus FADER reaches `artist_gain_db` and `mix_hash`: push `loadTrackMeta`, the heartbeat snapshot and the anchor census give sample rows `plugin_id = @signalsandsorcery/loops`, all three together. A neutral bus hashes like a pre-S-027 row (`b: 0`). |
| Ableton export | `scene.json` `bus[]` gets a `layer: 'loops'` recipe (`BUS_RECIPE_PLUGIN_LAYERS`), informational, `bakedIntoStems: false`; the extension ignores `bus` for every panel |
| Duck / WOB | Loops are duck and motion TARGETS (strip clusters at amount 0 = off). Triggers stay kick MIDI; a drum LOOP never pumps anything |
| Agent / CLI | `dsl_bus_*` accept `panel=loops` (aliases `loop`, `samples`, `sample`) |
| Freeze | Loop tracks cannot be frozen (`unsupported_kind`); nothing to match |
| Scene duplicate | Generic restamp covers `bus:@signalsandsorcery/loops:<scene>` |
| Portable archive import | REBUILD leg, then H1 routes the recreated loops (the S-021 caveat applies to loops as to drums) |
| Older builds | The folder persists in the edit; loops keep playing THROUGH it with whatever FX it holds, with no strip to change it |

### Tests

- `plugin-host-bus-loops.test.ts`: ownership, auto-engage with NULL stored
  ids, inert, never routes `tracks` rows, project scoping, track list
  unavailable, adopt with no replay, REBUILD, crossfade pair, disengage
  sticks, restamp.
- `loops-bus-reload-route.test.ts`: the real loader + loops host, save →
  reopen round trip with re-minted ids and NULLed `engine_track_id`; route on
  the loader's create leg only.
- `panel-bus-route.test.ts` (the helper, `createSampleTrackInScene`,
  `host.createTrack`) and `track-import-bus-route.test.ts` (Import "From
  scene").
- `scene-membership.test.ts` + `scene-operations-bus-membership.test.ts` (G3).
- `plugin-host-ownership-legacy-rows.test.ts` (G2, G4).
- `loops-bus-mix-parity.test.ts` (push / heartbeat / anchor / Ableton recipe).
- `bus-tools-loops.test.ts` (agent tools).
- Shared fake: `src/test/helpers/fake-panel-bus-engine.ts` (folder hierarchy,
  bus FX chains, `saveAndReopen()`).
