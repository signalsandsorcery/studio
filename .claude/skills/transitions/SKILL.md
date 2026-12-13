---
name: transitions
description: Transition-as-scene detail for sas-app. The authoring model (a transition is a loop_sections row with scene_type transition, 2/4/8/16 bars, target key), the Transition Designer and which panels wire it, the general render lock (its ten kinds, yield-to-user semantics, every holder) and the per-layer stem renders behind it. Use when working on transition scenes, the Transition Designer, or anything that takes or checks the render lock.
---

# Transitions: implementation detail

The always-loaded invariants (chord notation, the render lock, transition-IS-a-scene) live in `sas-app/CLAUDE.md`.
Paths relative to `sas-app/`.

## History (why the code looks like this)

The legacy autonomous six-stage pipeline was removed in `8c8b2a50` (2026-06-23). The `transitions` table (Migration 013)
is orphaned: the legacy `.sas` import that still inserted rows is gone (S-591C, D-672 refuses every legacy project),
040 still references it; `docs/transition-generator.md` describes the deleted system (historical banner added 2026-10-18).

## The live model

A transition IS a scene: a `loop_sections` row with `scene_type='transition'` plus `transition_from_scene_id` /
`transition_to_scene_id` soft references (Migration 073). Authored in the TARGET scene's key with a relaxed-but-anchored
contract (concrete `root:quality` chords, final bar forced to the target tonic). Loop length ∈ `ALLOWED_SCENE_BARS =
[2, 4, 8, 16]`, the same domain as any scene (`transition-scene-service.ts:75-93`, the `create_transition_scene` enum,
`CreateTransitionModal.tsx:20`); `ALLOWED_TRANSITION_BARS = [2, 4, 8]` in `transition-bars.ts` has no caller. Created by the +Transition UI via
`src/main/services/transition-scene-service.ts`, or by agents via `create_transition_scene`
(`src/main/tools/scene-operations.ts:1706`). Agent edits go through `src/main/tools/transition-designer-tools.ts`, which
resolves an explicit `transitionScene` with `findSceneBySelector`; on a core project the tool is core-routed, and the
music-DB narrowing that used to follow (`resolveTransitionScene`) is gone with the retired DB (the legacy job refuses
with `LEGACY_DB_RETIRED`, D-672).

## Transition Designer (per-panel content authoring)

The designer lives in SDK panel-core (`sas-plugin-sdk/src/panel-core/useGeneratorPanelCore.tsx:822-827` gate,
`GeneratorPanelShell.tsx:579-581` render) and is wired two ways: synth, bass and pad enable the shell flag; drum, instrument
and loops import `TransitionDesigner` directly; ensemble and arpeggiator opt out. `src/main/services/transition-designer-service.ts:105`
lists the families synth/drum/instrument/loops.

- MIDI panels: crossfade pairs and fades, two tracks sharing one generated part with per-layer sounds copied from the
  sources; live volume automation rides the engine `track.setVolumeAutomation` RPC
  (`src/audio-engine/engine-mixins/track.ts:208`, an engine-bridge method, not an SDK host method). Orphan fades are a
  crossfade with one empty endpoint. FX copying uses SDK `copyTrackFxFrom`.
- Loops panel: crossfade/fade/stutter/chopped/delay effects via `host.renderSampleEffect`, which runs the out-of-process
  [sas-audio-tool](../../../sas-native-tools/audio-tool/). It does not take the engine render lock.

## The render lock (`src/main/services/transition-render-lock.ts`)

Misnamed: it is the app's GENERAL render lock. `withLock({ kind, silent?, timeoutMs? (5 min default), onYieldRequest?, stepAsideIf? })`
(`:79-139`), `isTransitionRenderInProgress()`, refusal code `TRANSITION_RENDER_IN_PROGRESS`, UI hook
`useTransitionRenderState()`; released in `finally`. Background holders step aside for the user (S-115/S-190): a user
action can ask a background render to yield. `RenderLockKind` (`:54-65`): `transition` (default), `scene-mastering`,
`ableton-export`, `track-freeze`, `track-bounce-export`, `arranger-push`, `anchor-mix`, `arrangement-prep`,
`arrangement-export`. Holders today: `core-render-mastering.ts` (`scene-mastering`), `ableton-export-service.ts` (its IPC and tool entry points refuse today, see `sas-app/docs/ableton-export.md`),
`core-track-freeze.ts` (`track-freeze`, per track; the whole batch is covered by the separate freeze busy state,
`FREEZE_IN_PROGRESS`), `services/track-bounce.ts` (via `tools/export-audio.ts`) and `core-scene-export.ts`
(`track-bounce-export`), `anchor-mix-service.ts` + `tools/core/core-anchor-mix-handler.ts` (`anchor-mix`),
`tools/core/core-transport-handlers.ts` (`arrangement-prep`, silent: the core arrangement's renders). S-591C removed the
legacy arrangement prep and exporter (the old `arrangement-prep` / `arrangement-export` holders) and the cloud push
service (#268); the `arrangement-export` and `arranger-push` kinds have no holder now. Every deck-starting path refuses
while the lock is held (`ipc-handlers/deck.ts:82-89`, `deck-load-service.ts`); the lock is wired at boot to stop `loop-a`, reset loop-b and set the engine's
arrangement render lock (`src/main/index.ts:523-560`). Adding a holder: a new `RenderLockKind` + `withLock`. The three
busy codes side by side: skill `engine-bridge` §3.

## Per-layer rendering (stems)

Tracks bounce individually via `engine.sceneRenderOnly(sceneId, { trackIds })`
(`src/audio-engine/engine-mixins/performance-render.ts:49-64` → JSON-RPC `scene.renderOnly`). The engine's `trackIds` filter is
load-bearing and is hashed into the render-cache key. The legacy renderer temporarily unmuted tracks before filtering.
See the [app render mixin](../../../sas-app/src/audio-engine/engine-mixins/performance-render.ts) for the current call.
Stems cache in `layer_stems` (Migration 053) keyed by content hash; alt-track groups must pass
the include filter (skill `deck-playback`).
