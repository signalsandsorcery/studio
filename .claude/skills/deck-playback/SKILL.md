---
name: deck-playback
description: Deck and playback implementation map for sas-app. The two decks (loop-a live scenes, loop-b baked loops) on one output pair, the runDeckPlay gate order and the three busy refusals, PlaybackRuleEngine.prepareForPlayback, clone-then-mute, output routing, alt-track rotation, the two-row layout with the local arrangement playing through the engine, and the canonical tests. Use when editing deck, playback or audio-routing code, or debugging audio bleed, a deck that will not start or stop, or a refused Play.
---

# Deck playback: implementation map

The always-loaded rules live in `sas-app/CLAUDE.md` (§ Deck Playback Rules). Paths relative to `sas-app/` unless noted.

## Two decks, ONE stereo output

| Deck | Purpose | Content |
|---|---|---|
| **loop-a** (`LIVE_SCENE_DECK`, `src/shared/types/playback.types.ts:78`) | live composition: plays the project's own scenes, activated in place | one scene OR one transition at a time |
| **loop-b** | baked loop deck: a rendered WAV in the engine's `SimpleLoopPlayer` (`render_to_performance`, deck tools) | one scene OR one transition at a time |

Both decks, the sample preview and the monitor-only master chain play on the single routing `outputPair` (Settings →
Audio In / Out → Output Channels). The cue/main split and the Solo/Performance mode were retired 2026-09-27. `DeckId` is
`'loop-a' | 'loop-b'` (`src/shared/types/deck.types.ts:13`); `UIDeckId 'left' | 'right'` on the same file is residue from the
two-column era (the workstation is still mounted with `deckId="left"`).

**Layout today is two ROWS** (`src/renderer/components/DeckRows.tsx`): `LoopWorkstation` on top (scenes column + one
panel per enabled plugin), the local `ArrangementPane` below. The arrangement plays THROUGH THE ENGINE CORE (it cues an
arrangement of its document by id: `arrangement.play/stop/setPosition`, `src/main/services/core-arrangement-transport.ts`,
`src/main/tools/core/core-transport-handlers.ts`) under the D-039 one-owner handoff, not through the decks; the cloud `ArrangerPanel` iframe is that row's Cloud tab (skill `arranger`).

## The play path and its gates

`runDeckPlay` (`src/main/ipc-handlers/deck.ts:63`) is THE deck play path. In order:

1. `freezePlayRefusal` → `FREEZE_IN_PROGRESS` while a freeze batch runs (S-255/D-104, `freeze-operation-state.ts`).
2. `yieldBackgroundRender` + the render lock → `TRANSITION_RENDER_IN_PROGRESS` (`:77-89`; background holders step aside).
3. `isSceneRenderInFlight` → `RENDER_IN_PROGRESS` while an engine scene render runs (S-333, `:93-95`).
4. `prepareForPlayback(deck)` (`src/main/services/playback-rule-engine.ts:533`).
5. alt-track `enforceForScene` (`:494`).

The three codes and their gates are tabled in the `engine-bridge` skill §3. Two IPC trees coexist: `src/main/ipc-handlers/`
(the play path, routing, tracks) and the older `src/main/handlers/` (`engine-load.ts` deck-assignment wrappers). New deck
code goes in `ipc-handlers/`.

## Rule enforcement

| Component | Role | Location |
|---|---|---|
| `PlaybackRuleEngine` | PRIMARY enforcer: `prepareForPlayback(deck)` stops every other playing deck and bus-mutes it (`deckMute`), then `deckUnmute`s the target (`:572-597`) | `src/main/services/playback-rule-engine.ts` |
| App regression guards | Enforce the single play path and keep cross-deck stops in the rule engine | [no-direct-deck-play.test.ts](../../../sas-app/src/main/__tests__/no-direct-deck-play.test.ts) |

- `prepareForPlayback()` is called for both decks, loop-b included, before `performanceDeckPlay()` (`deck.ts:202,343`).
- loop-b's `SimpleLoopPlayer` answers only `performanceDeck.*` RPCs → stop it with `performanceDeckStopAndReset()`, never
  `deckStop()`; `stopDeck('loop-b')` and `stopAllDecks()` already use it. Its deck gain is `performanceDeck.setGain`
  through the app engine client. The historical engine clamped that value to 0–4.
- Cross-deck side effects live ONLY in the rule engine; `src/main/__tests__/ipc-deck-play-integration.test.ts` statically
  scans `deck.ts` for hand-written cross-deck stops, and `no-direct-deck-play.test.ts` guards the single play path.

## Output routing (one pair)

| File | Role |
|---|---|
| `src/shared/types/audio-routing.types.ts` | `AudioRoutingConfig { outputDeviceId, outputPair, input… }`; `normalizeAudioRoutingConfig` (`:157-175`) migrates legacy cue/main configs; `outputPair` is a preference never rewritten on device change |
| `src/main/services/audio-routing-service.ts` (`:78,141`) | the chokepoint: read normalized / persist first + apply + sample-rate invalidation + monitor sync; used by the IPC handler AND `audio_apply_routing_config` |
| `src/main/ipc-handlers/audio-routing.ts` | `audioRouting:*` IPC; emits `audio-routing:applied { outputPair }` |
| `src/renderer/contexts/AudioRoutingContext.tsx`, `components/AudioRoutingPanel.tsx` | `setOutputPair`; one "Output Channels" select |
| `audio.applyRoutingConfig` (see [app routing](../../../sas-app/src/main/services/audio-routing-service.ts)) | routes all tracks, both decks (incl. SimpleLoopPlayer) and the preview player to `outputPair` (legacy `soloOutputPair` still read as a fallback) |

Meters: `audio.getChannelLevels` reports per-deck meters (loop-a as ch 1-2, loop-b as ch 3-4) and the dummy test device
writes loop-b to channels 3-4 so integration tests can observe it: deck meters, not hardware routing.

## Clone-then-mute (scene cloned to loop-b)

The ORIGINAL scene must be muted or both copies sound on the one output. The engine's `activateScene()`/`setSceneSolo()` (legacy C++
names) mute within a deck only; the cross-deck mute is TypeScript's job: `deck-assignment:load-scene-to-deck` (`src/main/handlers/engine-load.ts:330`)
→ `loadSceneToDeck` in `src/main/services/deck-load-service.ts` (`:134,473,584,706`), which calls
`engine.setSceneMute(originalScene.id, true)` after the clone.

## Canonical tests (run after ANY deck-assignment / cloning / rule change)

`src/main/services/__tests__/playback-rule-engine.single-output.test.ts`, `playback-rule-engine.test.ts`,
`src/main/__tests__/ipc-deck-mutual-exclusivity.test.ts`, `ipc-deck-play-integration.test.ts`, `no-direct-deck-play.test.ts`.
Routing: `audio-routing-service.test.ts`, `src/shared/types/__tests__/audio-routing-normalize.test.ts`.

## Alt-track rotation (Migration 080)

Tracks grouped as alternatives (`tracks.alt_group_id` + `alt_group_order`) are variants of ONE part, never simultaneous:
one member plays per loop-a cycle.

| Piece | Location |
|---|---|
| pure rotation | `src/shared/alt-tracks/rotation.ts` (`normalizeActive` / `advanceActive` / `mutePlan`) |
| rotation service | `src/main/services/alt-track-playback-service.ts` (singleton; `start()` in `src/main/index.ts:1147`) |
| membership | `src/main/services/alt-track-group-service.ts` (host mixin + `track_alternatives` tool) |
| render include-filter | `src/main/services/alt-track-render-filter.ts` (`altTrackRenderOptions`) |
| host surface | `src/main/services/plugin-host-mixins/alt-tracks.ts` (SDK 2.66.0 flat form, 3.10.0 unit form) |

Rules: timing rides the engine's `deckBoundary` push filtered to `loop-a`; mutes are ENGINE-ONLY, never `tracks.muted`
(the arranger push drops DB-muted layers); enforce AFTER `prepareForPlayback` + the scene unmute, without advancing;
rotation pauses while a track is soloed or the group is pinned; every whole-scene render spreads
`...(await altTrackRenderOptions(sceneRef))` because a whole-scene render force-unmutes before rendering (the legacy C++ engine's `SceneRenderer.cpp`); the per-loop mute
flips deliberately do NOT broadcast `mutations:tool-executed` (UI rides the engine's `trackStateChanged`). Tests:
`src/shared/alt-tracks/__tests__/rotation.test.ts`, `alt-track-playback-service.test.ts`, `alt-track-render-filter.test.ts`,
`alt-track-group-service.test.ts`. Known limit: the flip lands up to ~10 ms after the
boundary; loop-b has no live rotation.
